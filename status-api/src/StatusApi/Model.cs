using System.Text.Json;
using System.Text.Json.Serialization;

namespace StatusApi;

// contracts/status-service.schema.json, status-list and status-error. Responses are built only from these
// types, so a field that is not named here cannot leave the process.
internal sealed record ServiceStatus(
    string Team, string Name, string Cloud, string Environment, string Owner,
    DateTimeOffset GeneratedAt, string? Url, Release Release, Signals Signals,
    IReadOnlyDictionary<string, string> Links)
{
    [JsonPropertyOrder(-2)]
    public string ApiVersion { get; } = "status.platform.jordandesigns.io/v1";

    [JsonPropertyOrder(-1)]
    public string Kind { get; } = "ServiceStatus";
}

internal sealed record Release(
    string? RequestedDigest, string? RunningDigest, string? RunningRevision,
    ReleaseState State, Confirmation Confirmation, string Reason, string Message,
    string? DeployPullRequest, DateTimeOffset? MergedAt);

internal sealed record Signals(
    Signal Gitops, Signal Infrastructure, Signal Health,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] Signal? Database);

internal sealed record Signal(SignalState State, string Reason, string Message, string Source, DateTimeOffset? ObservedAt);

internal sealed record ServiceList(IReadOnlyList<ServiceStatus> Items, bool Truncated);

internal sealed record Problem(string Error);

internal enum SignalState { Ok, Progressing, Failed, Unknown, Stale }

internal enum ReleaseState { Released, RollingOut, Failed, Unknown }

internal enum Confirmation { Ready, Accepted, None }

internal static class Json
{
    public static void Configure(JsonSerializerOptions o)
    {
        o.PropertyNamingPolicy = JsonNamingPolicy.CamelCase;
        o.Converters.Add(new JsonStringEnumConverter(JsonNamingPolicy.KebabCaseLower, allowIntegerValues: false));
    }
}
