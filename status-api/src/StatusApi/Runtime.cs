using System.Text.Json;
using System.Text.Json.Nodes;

namespace StatusApi;

// What the cloud's runtime says, read from the provider's observed state.
// ServingRevision is the revision the cloud last confirmed ready, and
// Template* is what it was last told to run. They differ mid-release.
internal sealed record Runtime(string? TemplateDigest, string? ServingRevision, string? ServingDigest, Confirmation Confirmation, AzureReading? Azure = null);

internal sealed record CloudKind(string Group, string Plural, string Kind, string Provider)
{
    public static CloudKind? For(string cloud) => cloud switch
    {
        "aws" => new("ecs.aws.m.upbound.io", "services", "Service", "provider-aws-ecs"),
        "azure" => new("containerapp.azure.m.upbound.io", "containerapps", "ContainerApp", "provider-azure-containerapp"),
        "gcp" => new("cloudrun.gcp.m.upbound.io", "v2services", "V2Service", "provider-gcp-cloudrun"),
        _ => null,
    };

    public static readonly CloudKind TaskDefinition = new("ecs.aws.m.upbound.io", "taskdefinitions", "TaskDefinition", "provider-aws-ecs");

    public string Path(string team, string name) =>
        $"/apis/{Group}/v1beta1/namespaces/{team}/{Plural}/{Uri.EscapeDataString(name)}";
}

internal static class RuntimeReader
{
    public static Runtime Read(string cloud, JsonNode? runtime, IEnumerable<JsonNode> taskDefinitions, Read azureState, DateTimeOffset now) => cloud switch
    {
        "aws" => Aws(runtime, taskDefinitions),
        "gcp" => Gcp(runtime),
        "azure" => Azure(runtime, azureState, now),
        _ => new(null, null, null, Confirmation.None),
    };

    // ECS reports the task definition it runs. The digest is on the matching
    // TaskDefinition object. An update waits for ECS steady state, and until
    // it ends the provider still shows the previous task definition. A create
    // does not wait (waitForSteadyState is false on a first release), so that
    // one is accepted and not ready, and so is one still being applied.
    private static Runtime Aws(JsonNode? svc, IEnumerable<JsonNode> taskDefinitions)
    {
        var arn = svc.At("status", "atProvider", "taskDefinition").Text();
        var digest = arn is null ? null : taskDefinitions
            .Where(t => t.At("status", "atProvider", "arn").Text() == arn)
            .Select(t => ContainerImage(t.At("spec", "forProvider", "containerDefinitions").Text()).Digest())
            .FirstOrDefault();
        if (arn is null)
        {
            return new(null, null, null, Confirmation.None);
        }

        if (svc.At("spec", "forProvider", "waitForSteadyState") is JsonValue wait && wait.GetValueKind() == JsonValueKind.False)
        {
            return new(digest, null, null, Confirmation.Accepted);
        }

        var applying = svc.Condition("AsyncOperation")?["reason"].Text() == "Ongoing";
        return new(digest, arn.LastSegment('/'), digest, applying ? Confirmation.Accepted : Confirmation.Ready);
    }

    // The template is the newest one, so its digest is the serving one only
    // when the newest revision is also the ready one.
    private static Runtime Gcp(JsonNode? svc)
    {
        var at = svc.At("status", "atProvider");
        var digest = at.At("template", "containers").Items().FirstOrDefault()?["image"].Text().Digest();
        var created = at.At("latestCreatedRevision").Text();
        var ready = at.At("latestReadyRevision").Text();
        var current = ready is not null && created == ready && !at.At("reconciling").True();
        return new(digest, ready.LastSegment('/'), current ? digest : null, current ? Confirmation.Ready : Confirmation.None);
    }

    // The provider's own spec names the image of the release the checker
    // confirms, because the release is a hash that includes the image.
    private static Runtime Azure(JsonNode? app, Read state, DateTimeOffset now)
    {
        var reading = AzureReadiness.Read(app, state, now);
        var digest = app.At("spec", "forProvider", "template", "container").Items().FirstOrDefault()?["image"].Text().Digest();
        var ready = reading.Verdict == AzureVerdict.Ready;
        return new(digest, reading.ReadyRevision, ready ? digest : null, ready ? Confirmation.Ready
            : reading.Verdict == AzureVerdict.Accepted ? Confirmation.Accepted : Confirmation.None, reading);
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
