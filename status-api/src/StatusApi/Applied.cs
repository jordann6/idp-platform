using System.Text.Json.Nodes;

namespace StatusApi;

internal enum Applied { Yes, NotYet, Unknown }

// Whether a provider has applied everything a managed resource asks for. A
// changed spec sits next to the cloud's old state until then, and stays there
// when the cloud refuses the change, so neither may count as a release.
internal static class AppliedReader
{
    // From the conditions alone. Unknown means the provider's last read or
    // write failed, so what it shows can be old.
    public static Applied Conditions(JsonNode? resource)
    {
        if (resource is null || resource.Deleting() || resource.Condition("Synced") is not { } synced)
        {
            return Applied.NotYet;
        }

        if (synced["status"].Text() != "True")
        {
            return Applied.Unknown;
        }

        return (synced["observedGeneration"].Number() < resource.At("metadata", "generation").Number())
            || resource.Condition("LastAsyncOperation")?["status"].Text() == "False" ? Applied.NotYet : Applied.Yes;
    }

    // Every field of the V2Service that a claim can change, or that changes
    // with its databaseRef. The field shapes are those of
    // provider-gcp-cloudrun v3.0.0.
    public static Applied CloudRun(JsonNode? service)
    {
        var wanted = service.At("spec", "forProvider");
        var got = service.At("status", "atProvider");
        return Conditions(service) is var applied and not Applied.Yes ? applied
            : Same(wanted, got, "ingress")
                && Same(wanted, got, "template", "serviceAccount")
                && Same(wanted, got, "template", "scaling", "maxInstanceCount")
                // The network's name can come back as a full path, so only
                // whether the service is attached is compared.
                && (Value(wanted.At("template", "vpcAccess")) is null) == (Value(got.At("template", "vpcAccess")) is null)
                && SameContainer(Container(wanted), Container(got)) ? Applied.Yes : Applied.NotYet;
    }

    // On AWS the health path and the visibility are not in the task
    // definition, so they change nothing that ECS reports.
    public static Applied LoadBalancer(JsonNode? targetGroup, JsonNode? listenerRule)
    {
        var (group, rule) = (Conditions(targetGroup), Conditions(listenerRule));
        return group == Applied.Unknown || rule == Applied.Unknown ? Applied.Unknown
            : group == Applied.Yes && rule == Applied.Yes
                && Same(targetGroup.At("spec", "forProvider"), targetGroup.At("status", "atProvider"), "healthCheck", "path")
                && Same(listenerRule.At("spec", "forProvider"), listenerRule.At("status", "atProvider"), "listenerArn") ? Applied.Yes : Applied.NotYet;
    }

    public static JsonNode? Container(JsonNode? service) => service.At("template", "containers").Items().FirstOrDefault();

    private static bool SameContainer(JsonNode? wanted, JsonNode? got) =>
        Same(wanted, got, "image")
        && Same(wanted, got, "ports", "containerPort")
        && Same(wanted, got, "resources", "limits", "cpu")
        && Same(wanted, got, "resources", "limits", "memory")
        && Same(wanted, got, "startupProbe", "httpGet", "port")
        && HealthPath(wanted) == HealthPath(got)
        && Environment(wanted).SequenceEqual(Environment(got));

    // The provider's documented default is /, so a probe without a path has
    // that one. No probe at all has none.
    private static string? HealthPath(JsonNode? container) =>
        container.At("startupProbe", "httpGet") is JsonObject probe ? probe["path"].Text() ?? "/" : null;

    // The provider keeps the variables as a set, so their order means nothing.
    private static IEnumerable<(string?, string?, string?, string?)> Environment(JsonNode? container) =>
        container.At("env").Items().Select(e =>
        {
            var secret = e.At("valueSource", "secretKeyRef");
            return (e["name"].Text(), e["value"].Text(), secret.At("secret").Text().LastSegment('/'), secret.At("version").Text());
        }).Order();

    private static bool Same(JsonNode? wanted, JsonNode? got, params ReadOnlySpan<string> path) =>
        JsonNode.DeepEquals(Value(wanted.At(path)), Value(got.At(path)));

    // Cloud Run and the provider leave out a field that is empty, zero or
    // false. So a missing field equals a requested zero, and nothing else.
    private static JsonNode? Value(JsonNode? node) => node switch
    {
        JsonObject { Count: 0 } or JsonArray { Count: 0 } => null,
        JsonValue v when v.GetValueKind() == System.Text.Json.JsonValueKind.False || v.Number() == 0 || (v.GetValueKind() == System.Text.Json.JsonValueKind.String && v.Text() is null) => null,
        _ => node,
    };
}
