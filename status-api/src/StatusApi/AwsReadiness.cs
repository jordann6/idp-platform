using System.Text.Json.Nodes;

namespace StatusApi;

// Whether ECS confirmed a release is ready, the counterpart of AzureReadiness.
// The claim's Released is not enough here either. The provider does not wait
// for steady state when it creates a service, and nothing it reports later
// tells a first release that waited from one that did not.
//
// PROVISIONAL. The AWS checker is not final, so every name below that belongs
// to it is a guess. These five constants are the only place to change.
internal static class AwsReadiness
{
    public const string State = "aws-release-state";
    private const string Releases = "awsReleases";
    private const string TaskDefinition = "taskDefinition";
    private const string StateField = "state";
    private const string ReadyState = "ready";

    public static Readiness Read(JsonNode? service, Read state, DateTimeOffset now)
    {
        var wanted = service.At("spec", "forProvider", "taskDefinition").Text();
        var handedOver = wanted is not null && service.At("status", "atProvider", "taskDefinition").Text() == wanted
            && service.Condition("LastAsyncOperation")?["status"].Text() != "False";

        var reading = Reading.Open(state, Releases, now);
        if (service.At("metadata", "annotations", "crossplane.io/external-name").Text() is not { } name
            || reading.Releases.At("apps", name) is not JsonObject entry)
        {
            var none = reading.State == ReadingState.Current ? ReadingState.Unknown : reading.State;
            return new(handedOver ? Readiness.WithoutEntry(none) : Verdict.Updating, none, null, reading.ObservedAt);
        }

        // family:revision, with or without the ARN in front of it.
        var seen = entry[TaskDefinition].Text().LastSegment('/');
        var ready = entry[StateField].Text() == ReadyState;
        var verdict = !handedOver ? Verdict.Updating
            : ready && seen is not null && seen == wanted.LastSegment('/') ? Verdict.Ready
            : Verdict.Accepted;
        return new(verdict, ReadingState.Current, ready ? seen : null, reading.ObservedAt);
    }
}
