using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace StatusApi;

// The two contract routes. Reads for the claim, the runtime and the Argo
// Application go out as the team. Only the controllers' Deployments and the
// readiness checkers' results are read as this service, because they belong to
// the platform. A result covers every team, so only the own app's entry is used.
internal sealed partial class Services(Cluster cluster, IConfiguration config, TimeProvider clock)
{
    private readonly Safe _safe = new((config["MASK_LITERALS"] ?? "").Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries));

    // The token comes from the context and not as an argument, because an
    // argument is bound before the filter sets the deadline.
    public static void Map(WebApplication app)
    {
        var team = app.MapGroup("/v1/teams/{team}/services").AddEndpointFilter(Caller.RequireTeamAsync);
        team.MapGet("", (string team, Services s, HttpContext http) => s.ListAsync(team, http.RequestAborted));
        team.MapGet("/{name}", (string team, string name, Services s, HttpContext http) => s.GetAsync(team, name, http.RequestAborted));
    }

    private static string Claims(string team) => $"/apis/platform.jordandesigns.io/v1alpha1/namespaces/{team}/webservices";

    private async Task<IResult> GetAsync(string team, string name, CancellationToken ct)
    {
        if (!Name().IsMatch(name))
        {
            return NotFound();
        }

        var claim = await cluster.AsTeamAsync(team, $"{Claims(team)}/{name}", ct);
        return claim.Result == ReadResult.Missing ? NotFound()
            : claim.Body is null ? Unavailable()
            : Results.Json(await StatusAsync(team, claim.Body, await SharedAsync(team, ct), ct));
    }

    // Page by page and one service at a time, so memory does not grow with
    // the number of services, and the API server is not asked for everything
    // at once.
    private async Task<IResult> ListAsync(string team, CancellationToken ct)
    {
        Shared? shared = null;
        var items = new List<ServiceStatus>();
        string? next = null;
        do
        {
            var limit = Math.Min(Limits.PageSize, Limits.MaxServices - items.Count);
            var page = await cluster.AsTeamAsync(team,
                $"{Claims(team)}?limit={limit}{(next is null ? "" : "&continue=" + Uri.EscapeDataString(next))}", ct);
            if (page.Body is null)
            {
                return Unavailable();
            }

            shared ??= await SharedAsync(team, ct);
            foreach (var claim in page.Body.At("items").Items())
            {
                items.Add(await StatusAsync(team, claim, shared, ct));
            }

            next = page.Body.At("metadata", "continue").Text();
        }
        while (next is not null && items.Count < Limits.MaxServices);

        return Results.Json(new ServiceList(items, next is not null));
    }

    private sealed record Shared(Read Application, Read Controllers)
    {
        public Dictionary<string, Read> Checkers { get; } = [];
    }

    private async Task<Shared> SharedAsync(string team, CancellationToken ct)
    {
        var application = cluster.AsTeamAsync(team, $"/apis/argoproj.io/v1alpha1/namespaces/argocd/applications/{team}", ct);
        var controllers = cluster.AsSelfAsync("/apis/apps/v1/namespaces/crossplane-system/deployments", ct);
        await Task.WhenAll(application, controllers);
        return new(await application, await controllers);
    }

    private async Task<ServiceStatus> StatusAsync(string team, JsonNode claim, Shared shared, CancellationToken ct)
    {
        var missing = new Read(ReadResult.Missing);
        var (runtime, checker, aws) = (missing, missing, AwsParts.None);
        var claimName = claim.At("metadata", "name").Text() ?? "";
        var kind = CloudKind.For(Status.CloudOf(claim));
        if (kind is not null && claim.Composed(kind.Group, kind.Kind) is { } name)
        {
            runtime = await cluster.AsTeamAsync(team, kind.Path(team, name), ct);
            if (kind.Kind == "Service")
            {
                aws = new(await cluster.AsTeamAsync(team, CloudKind.TaskDefinitions(team, claimName), ct),
                    await LoadBalancerAsync("LBTargetGroup"), await LoadBalancerAsync("LBListenerRule"));
            }

            if (kind.Checker is not null && !shared.Checkers.TryGetValue(kind.Checker, out checker!))
            {
                checker = shared.Checkers[kind.Checker] = await cluster.AsSelfAsync(Reading.Path(kind.Checker), ct);
            }
        }

        var seen = new Observed(claim, shared.Application, runtime, aws, checker,
            Controller(shared.Controllers, "crossplane"), kind is null ? ControllerState.Running : Controller(shared.Controllers, kind.Provider), clock.GetUtcNow());
        return Status.Build(team, claimName, seen, _safe);

        async Task<Read> LoadBalancerAsync(string part) => claim.Composed(CloudKind.LoadBalancing, part) is { } found
            ? await cluster.AsTeamAsync(team, CloudKind.LoadBalancer(team, part.ToLowerInvariant() + "s", found), ct)
            : missing;
    }

    // A provider's Deployment is named after its package revision, for example
    // provider-aws-ecs-1a2b3c4d5e6f. Crossplane's own is just crossplane.
    private static ControllerState Controller(Read deployments, string name)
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
