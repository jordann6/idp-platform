using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace StatusApi;

// The two contract routes. Reads for the claim, the runtime and the Argo
// Application go out as the team. Only the controllers' Deployments and the
// Azure checker's reading are read as this service, because they belong to the
// platform. The reading covers every team, so only the own app's entry is used.
internal sealed partial class Services(Cluster cluster, IConfiguration config, TimeProvider clock)
{
    private readonly string[] _maskLiterals =
        (config["MASK_LITERALS"] ?? "").Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);

    public static void Map(WebApplication app)
    {
        var team = app.MapGroup("/v1/teams/{team}/services").AddEndpointFilter(Caller.RequireTeamAsync);
        team.MapGet("", (string team, Services s, CancellationToken ct) => s.ListAsync(team, ct));
        team.MapGet("/{name}", (string team, string name, Services s, CancellationToken ct) => s.GetAsync(team, name, ct));
    }

    private static string Claims(string team) => $"/apis/platform.jordandesigns.io/v1alpha1/namespaces/{team}/webservices";

    private async Task<IResult> GetAsync(string team, string name, CancellationToken ct)
    {
        if (!Name().IsMatch(name))
        {
            return NotFound();
        }

        var claim = await cluster.AsTeamAsync(team, $"{Claims(team)}/{name}", ct);
        if (claim.Result == ReadResult.Missing)
        {
            return NotFound();
        }

        if (claim.Body is null)
        {
            return Unavailable();
        }

        var shared = await SharedAsync(team, ct);
        return Results.Json(await StatusAsync(team, claim.Body, shared, ct));
    }

    private async Task<IResult> ListAsync(string team, CancellationToken ct)
    {
        var claims = await cluster.AsTeamAsync(team, Claims(team), ct);
        if (claims.Body is null)
        {
            return Unavailable();
        }

        var shared = await SharedAsync(team, ct);
        var items = new List<ServiceStatus>();
        // One at a time. Teams have a handful of services, and the API server
        // shares two CPUs with everything else.
        foreach (var claim in claims.Body.At("items").Items())
        {
            items.Add(await StatusAsync(team, claim, shared, ct));
        }

        return Results.Json(new ServiceList(items));
    }

    private sealed record Shared(Read Application, Read Controllers);

    private async Task<Shared> SharedAsync(string team, CancellationToken ct)
    {
        var application = cluster.AsTeamAsync(team, $"/apis/argoproj.io/v1alpha1/namespaces/argocd/applications/{team}", ct);
        var controllers = cluster.AsSelfAsync("/apis/apps/v1/namespaces/crossplane-system/deployments", ct);
        await Task.WhenAll(application, controllers);
        return new(await application, await controllers);
    }

    private async Task<ServiceStatus> StatusAsync(string team, JsonNode claim, Shared shared, CancellationToken ct)
    {
        var kind = CloudKind.For(Status.CloudOf(claim) ?? "");
        var runtime = new Read(ReadResult.Missing);
        var taskDefinitions = new List<JsonNode>();
        if (kind is not null)
        {
            foreach (var name in Refs(claim, kind))
            {
                runtime = await cluster.AsTeamAsync(team, kind.Path(team, name), ct);
            }

            if (kind.Provider == CloudKind.TaskDefinition.Provider)
            {
                // Listed by claim, because the claim names only the newest one
                // and ECS still runs the previous one mid-release.
                var name = Uri.EscapeDataString(claim.At("metadata", "name").Text() ?? "");
                var read = await cluster.AsTeamAsync(team, $"{CloudKind.TaskDefinition.Path(team, "")[..^1]}?labelSelector=crossplane.io%2Fcomposite%3D{name}", ct);
                taskDefinitions.AddRange(read.Body.At("items").Items());
            }
        }

        var azureState = kind?.Kind == "ContainerApp"
            ? await cluster.AsSelfAsync(AzureReadiness.StatePath, ct)
            : new Read(ReadResult.Missing);
        var seen = new Observed(claim, shared.Application, runtime, taskDefinitions,
            Controller(shared.Controllers, "crossplane"), Controller(shared.Controllers, kind?.Provider ?? ""), azureState, clock.GetUtcNow());
        return Status.Build(team, claim.At("metadata", "name").Text() ?? "", seen, _maskLiterals);
    }

    private static IEnumerable<string> Refs(JsonNode claim, CloudKind kind) =>
        claim.At("spec", "crossplane", "resourceRefs").Items()
            .Where(r => r["kind"].Text() == kind.Kind && (r["apiVersion"].Text() ?? "").StartsWith(kind.Group + "/", StringComparison.Ordinal))
            .Select(r => r["name"].Text()).OfType<string>();

    // A provider's Deployment is named after its package revision, for example
    // provider-aws-ecs-1a2b3c4d5e6f. Crossplane's own is just crossplane.
    internal static ControllerState Controller(Read deployments, string name)
    {
        if (deployments.Body is null)
        {
            return ControllerState.Unreadable;
        }

        return deployments.Body.At("items").Items().Any(d =>
            d.At("metadata", "name").Text() is { } n
            && (n == name || (n.StartsWith(name + "-", StringComparison.Ordinal) && n.Length > name.Length + 1 && n[(name.Length + 1)..].All(char.IsAsciiHexDigitLower)))
            && d.At("status", "availableReplicas").Number() > 0)
            ? ControllerState.Running
            : ControllerState.Stopped;
    }

    private static IResult NotFound() => Caller.Answer(StatusCodes.Status404NotFound, "no such service in this team");

    private static IResult Unavailable() => Caller.Answer(StatusCodes.Status503ServiceUnavailable, "the platform could not be read");

    [GeneratedRegex(@"\A[a-z]([a-z0-9-]{0,28}[a-z0-9])?\z")]
    private static partial Regex Name();
}
