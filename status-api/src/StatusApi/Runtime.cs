using System.Text.Json;
using System.Text.Json.Nodes;

namespace StatusApi;

// What the cloud's runtime says. TemplateDigest is what it was last told to
// run, and ServingDigest belongs to the revision last confirmed ready.
// DigestsUnread means they could not be read, which is not the same as absent.
internal sealed record Runtime(string? TemplateDigest, string? ServingDigest, Readiness Readiness, bool DigestsUnread = false);

internal sealed record CloudKind(string Group, string Plural, string Kind, string Provider, string? Checker)
{
    public static CloudKind? For(string cloud) => cloud switch
    {
        "aws" => new("ecs.aws.m.upbound.io", "services", "Service", "provider-aws-ecs", AwsReadiness.State),
        "azure" => new("containerapp.azure.m.upbound.io", "containerapps", "ContainerApp", "provider-azure-containerapp", AzureReadiness.State),
        "gcp" => new("cloudrun.gcp.m.upbound.io", "v2services", "V2Service", "provider-gcp-cloudrun", null),
        _ => null,
    };

    public string Path(string team, string name) =>
        $"/apis/{Group}/v1beta1/namespaces/{team}/{Plural}/{Uri.EscapeDataString(name)}";

    // Listed by claim, because the claim names only the newest one and ECS
    // still runs the previous one mid-release.
    public static string TaskDefinitions(string team, string claim) =>
        $"/apis/ecs.aws.m.upbound.io/v1beta1/namespaces/{team}/taskdefinitions?limit=10&labelSelector=crossplane.io%2Fcomposite%3D{Uri.EscapeDataString(claim)}";
}

internal static class RuntimeReader
{
    public static Runtime Read(string cloud, JsonNode? runtime, Read taskDefinitions, Read checker, DateTimeOffset now) => cloud switch
    {
        "aws" => Aws(runtime, taskDefinitions, AwsReadiness.Read(runtime, checker, now)),
        "azure" => Azure(runtime, AzureReadiness.Read(runtime, checker, now)),
        "gcp" => Gcp(runtime),
        _ => new(null, null, new(Verdict.Unknown, ReadingState.Unknown, null, null)),
    };

    private static Runtime Aws(JsonNode? svc, Read taskDefinitions, Readiness readiness)
    {
        string? DigestOf(string? revision) => revision is null ? null : taskDefinitions.Body.At("items").Items()
            .Where(t => t.At("status", "atProvider", "arn").Text().LastSegment('/') == revision)
            .Select(t => ContainerImage(t.At("spec", "forProvider", "containerDefinitions").Text()).Digest())
            .FirstOrDefault();
        return new(DigestOf(svc.At("spec", "forProvider", "taskDefinition").Text().LastSegment('/')), DigestOf(readiness.Serving),
            readiness, taskDefinitions.Result != ReadResult.Found);
    }

    // The provider's own spec names the image of the release the checker
    // confirms, because the release is a hash that includes the image.
    private static Runtime Azure(JsonNode? app, Readiness readiness)
    {
        var digest = app.At("spec", "forProvider", "template", "container").Items().FirstOrDefault()?["image"].Text().Digest();
        return new(digest, readiness.Verdict == Verdict.Ready ? digest : null, readiness);
    }

    // Cloud Run names the newest revision and the newest ready one, so no
    // checker is needed. The template is the newest one's.
    private static Runtime Gcp(JsonNode? svc)
    {
        var at = svc.At("status", "atProvider");
        var container = at.At("template", "containers").Items().FirstOrDefault();
        var digest = container?["image"].Text().Digest();
        var created = at.At("latestCreatedRevision").Text();
        var ready = at.At("latestReadyRevision").Text();
        var failed = at.At("terminalCondition").Items().Any(c => c["state"].Text() == "CONDITION_FAILED");
        var wanted = svc.At("spec", "forProvider", "template", "containers").Items().FirstOrDefault();
        var settled = created is not null && !at.At("reconciling").True() && SamePorts(wanted, container);
        var confirmed = settled && created == ready && !failed;
        return new(digest, confirmed ? digest : null, new(confirmed ? Verdict.Ready : Verdict.Updating, ReadingState.Current,
            failed && created == ready ? null : ready.LastSegment('/'), null));
    }

    // The claim's own check does not look at the port, so a new port would
    // read as released until the provider applies it.
    private static bool SamePorts(JsonNode? wanted, JsonNode? got) =>
        Port(wanted) is not { } a || Port(got) is not { } b || a == b;

    private static long? Port(JsonNode? container) =>
        ((container.At("ports") is JsonArray list ? list.FirstOrDefault() : container.At("ports")).At("containerPort")).Number();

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
