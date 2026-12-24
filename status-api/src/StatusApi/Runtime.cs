using System.Text.Json;
using System.Text.Json.Nodes;

namespace StatusApi;

// What the cloud's runtime says. TemplateDigest is what it was last told to
// run, and ServingDigest belongs to the revision last confirmed ready.
// Unread means a part of it could not be read, which is not the same as absent.
internal sealed record Runtime(string? TemplateDigest, string? ServingDigest, Readiness Readiness, bool Unread = false);

// What AWS spreads over more objects than the ECS service.
internal sealed record AwsParts(Read TaskDefinitions, Read TargetGroup, Read ListenerRule)
{
    public static readonly AwsParts None = new(new(ReadResult.Missing), new(ReadResult.Missing), new(ReadResult.Missing));

    public bool Unread => TaskDefinitions.Result != ReadResult.Found
        || TargetGroup.Result == ReadResult.Unreadable || ListenerRule.Result == ReadResult.Unreadable;
}

internal sealed record CloudKind(string Group, string Plural, string Kind, string Provider, string? Checker)
{
    public const string LoadBalancing = "elbv2.aws.m.upbound.io";

    public static CloudKind? For(string cloud) => cloud switch
    {
        "aws" => new("ecs.aws.m.upbound.io", "services", "Service", "provider-aws-ecs", AwsReadiness.State),
        "azure" => new("containerapp.azure.m.upbound.io", "containerapps", "ContainerApp", "provider-azure-containerapp", AzureReadiness.State),
        "gcp" => new("cloudrun.gcp.m.upbound.io", "v2services", "V2Service", "provider-gcp-cloudrun", null),
        _ => null,
    };

    public string Path(string team, string name) =>
        $"/apis/{Group}/v1beta1/namespaces/{team}/{Plural}/{Uri.EscapeDataString(name)}";

    public static string LoadBalancer(string team, string plural, string name) =>
        $"/apis/{LoadBalancing}/v1beta1/namespaces/{team}/{plural}/{Uri.EscapeDataString(name)}";

    // Listed by claim, because the claim names only the newest one and ECS
    // still runs the previous one mid-release.
    public static string TaskDefinitions(string team, string claim) =>
        $"/apis/ecs.aws.m.upbound.io/v1beta1/namespaces/{team}/taskdefinitions?limit=10&labelSelector=crossplane.io%2Fcomposite%3D{Uri.EscapeDataString(claim)}";
}

internal static class RuntimeReader
{
    public static Runtime Read(string cloud, JsonNode claim, JsonNode? runtime, AwsParts aws, Read checker, DateTimeOffset now) => cloud switch
    {
        "aws" => Aws(claim, runtime, aws, AwsReadiness.Read(runtime, checker, now)),
        "azure" => Azure(runtime, AzureReadiness.Read(runtime, checker, now)),
        "gcp" => Gcp(runtime),
        _ => new(null, null, new(Verdict.Unknown, ReadingState.Unknown, null, null)),
    };

    private static Runtime Aws(JsonNode claim, JsonNode? svc, AwsParts aws, Readiness readiness)
    {
        static string? RevisionOf(JsonNode task) => task.At("status", "atProvider", "arn").Text().LastSegment('/');
        string? DigestOf(string? revision) => revision is null ? null : aws.TaskDefinitions.Body.At("items").Items()
            .Where(t => RevisionOf(t) == revision)
            .Select(t => ContainerImage(t.At("spec", "forProvider", "containerDefinitions").Text()).Digest())
            .FirstOrDefault();
        var wanted = svc.At("spec", "forProvider", "taskDefinition").Text().LastSegment('/');

        // While a new task definition is being registered the Service still
        // names the previous one, and so do its reading and any old failure.
        var newest = claim.Composed("ecs.aws.m.upbound.io", "TaskDefinition");
        var registered = wanted is not null && newest is not null && aws.TaskDefinitions.Body.At("items").Items()
            .Any(t => t.At("metadata", "name").Text() == newest && RevisionOf(t) == wanted);
        var verdict = !registered ? Verdict.Updating
            : readiness.Verdict is Verdict.Ready or Verdict.Accepted ? AppliedReader.LoadBalancer(aws.TargetGroup.Body, aws.ListenerRule.Body) switch
            {
                Applied.Yes => readiness.Verdict,
                Applied.Unknown => Verdict.Unknown,
                _ => Verdict.Updating,
            }
            : readiness.Verdict;
        return new(DigestOf(wanted), DigestOf(readiness.Serving), readiness with { Verdict = verdict }, aws.Unread);
    }

    // The provider's own spec names the image of the release the checker
    // confirms, because the release is a hash that includes the image.
    private static Runtime Azure(JsonNode? app, Readiness readiness)
    {
        var digest = app.At("spec", "forProvider", "template", "container").Items().FirstOrDefault()?["image"].Text().Digest();
        return new(digest, readiness.Verdict == Verdict.Ready ? digest : null, readiness);
    }

    // Cloud Run names the newest revision and the newest ready one, so no
    // checker is needed. The template is the newest one's. Both are of the
    // change before this one until the provider has applied this one.
    private static Runtime Gcp(JsonNode? svc)
    {
        var at = svc.At("status", "atProvider");
        var digest = AppliedReader.Container(at)?["image"].Text().Digest();
        var applied = AppliedReader.CloudRun(svc);
        if (applied == Applied.Unknown)
        {
            return new(digest, null, new(Verdict.Unknown, ReadingState.Unknown, null, null));
        }

        var created = at.At("latestCreatedRevision").Text();
        var ready = at.At("latestReadyRevision").Text();
        var states = at.At("terminalCondition").Items().Select(c => c["state"].Text()).ToList();
        var confirmed = applied == Applied.Yes && !at.At("reconciling").True()
            && created is not null && created == ready && states is ["CONDITION_SUCCEEDED"];
        return new(digest, confirmed ? digest : null, new(confirmed ? Verdict.Ready : Verdict.Updating, ReadingState.Current,
            created == ready && states.Contains("CONDITION_FAILED") ? null : ready.LastSegment('/'), null));
    }

    // containerDefinitions is a JSON string that also holds environment
    // values, so only the image is taken out of it.
    private static string? ContainerImage(string? definitions)
    {
        if (definitions is null)
        {
            return null;
        }

        try
        {
            using var doc = JsonDocument.Parse(definitions);
            return doc.RootElement.ValueKind == JsonValueKind.Array && doc.RootElement.GetArrayLength() > 0
                && doc.RootElement[0].TryGetProperty("image", out var image) ? image.GetString() : null;
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException)
        {
            return null;
        }
    }
}
