using System.Text.Json.Nodes;

namespace StatusApi;

// Whether Azure confirmed a release is ready, from the entry that
// platform/azure-release-checker writes. The claim's Released is not enough.
// Before that checker existed it meant only that Azure accepted the template
// (B3 on 2026-12-24), and the condition looks the same either way.
//
// An entry counts for this release only when it names the release and the
// revision the provider sees as the latest, because a release hash can come
// back when A is followed by B and then A again.
internal static class AzureReadiness
{
    public const string State = "azure-release-state";

    public static Readiness Read(JsonNode? app, Read state, DateTimeOffset now)
    {
        var wanted = app.At("spec", "forProvider", "tags", "Release").Text();
        var handedOver = wanted is not null && app.At("status", "atProvider", "tags", "Release").Text() == wanted
            && app.Condition("LastAsyncOperation")?["status"].Text() != "False";

        var reading = Reading.Open(state, "azureReleases", now);
        if (app.At("metadata", "annotations", "crossplane.io/external-name").Text() is not { } name
            || reading.Releases.At("apps", name) is not JsonObject entry)
        {
            var none = reading.State == ReadingState.Current ? ReadingState.Unknown : reading.State;
            return new(handedOver ? Readiness.WithoutEntry(none) : Verdict.Updating, none, null, reading.ObservedAt);
        }

        var latest = entry["latestRevision"].Text();
        var ready = entry["readyRevision"].Text();
        var said = entry["state"].Text();
        var mine = entry["release"].Text() == wanted && latest is not null
            && latest == app.At("status", "atProvider", "latestRevisionName").Text();
        var verdict = !handedOver ? Verdict.Updating
            : !mine ? Verdict.Accepted
            : said == "ready" && latest == ready ? Verdict.Ready
            : said is "failed" or "not-ready" ? Verdict.Failed
            : Verdict.Accepted;
        // A failed update of the ready revision itself says nothing about
        // whether that revision still serves.
        return new(verdict, ReadingState.Current, said == "ready" || ready != latest ? ready : null, reading.ObservedAt);
    }
}
