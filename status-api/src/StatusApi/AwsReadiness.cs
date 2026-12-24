using System.Text.Json.Nodes;

namespace StatusApi;

// Whether ECS confirmed a release is ready, from the entry that
// platform/aws-release-checker writes, the counterpart of AzureReadiness. The
// provider does not wait for steady state when it creates a service, and
// nothing it reports later tells a first release that waited from one that
// did not.
//
// An entry is about the service's primary deployment. Its state counts for
// this release only when that deployment runs the requested task definition.
// ECS never uses a revision number twice.
internal static class AwsReadiness
{
    public const string State = "aws-release-state";

    public static Readiness Read(JsonNode? service, Read state, DateTimeOffset now)
    {
        var wanted = service.At("spec", "forProvider", "taskDefinition").Text();
        var handedOver = wanted is not null && service.At("status", "atProvider", "taskDefinition").Text() == wanted
            && service.Condition("LastAsyncOperation")?["status"].Text() != "False";

        var reading = Reading.Open(state, "awsReleases", now);
        if (service.At("metadata", "annotations", "crossplane.io/external-name").Text() is not { } name
            || reading.Releases.At("services", name) is not JsonObject entry)
        {
            var none = reading.State == ReadingState.Current ? ReadingState.Unknown : reading.State;
            return new(handedOver ? Readiness.WithoutEntry(none) : Verdict.Updating, none, null, reading.ObservedAt);
        }

        // family:revision, as in the last part of the ARN.
        var release = wanted.LastSegment('/');
        var primary = entry["taskDefinition"].Text();
        var said = entry["state"].Text();
        var ready = primary is not null && said == "ready" && entry["rolloutState"].Text() == "COMPLETED";
        var mine = primary is not null && primary == release;
        // After a rollback the primary deployment is an earlier release's. The
        // failure stays in the entry long after that, so it counts only when
        // it names the requested task definition and nothing else does.
        var failed = mine ? said is "failed" or "not-ready"
            : release is not null && entry.At("lastFailure", "taskDefinition").Text() == release;
        var verdict = failed ? Verdict.Failed
            : !handedOver ? Verdict.Updating
            : mine && ready ? Verdict.Ready
            : Verdict.Accepted;
        // Only a completed deployment, or one ECS gave up on with nothing to
        // go back to, says what serves. During any other the earlier one can
        // still be serving, and the entry does not hold it.
        return new(verdict, ready || said == "failed" ? ReadingState.Current : ReadingState.InProgress, ready ? primary : null, reading.ObservedAt);
    }
}
