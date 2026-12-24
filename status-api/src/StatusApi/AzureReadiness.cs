using System.Text.Json.Nodes;

namespace StatusApi;

internal enum AzureVerdict
{
    // No checker in this cluster, or the checker has not confirmed this
    // release. Azure accepted it and nothing more is known.
    Accepted,
    Ready,
    // Azure has not finished taking the update.
    Updating,
    // There is a checker, but no reading of this app that can be used.
    Unknown,
    // The same, because the reading is older than 5 minutes.
    Stale,
}

internal sealed record AzureReading(AzureVerdict Verdict, string? ReadyRevision = null, DateTimeOffset? ObservedAt = null);

// The one place that decides whether Azure confirmed a release is ready.
//
// The claim's Released cannot be trusted here. Before the readiness checker
// existed it meant only that Azure accepted the template (B3 on 2026-12-24),
// and the condition looks the same either way. So this reads the checker's own
// reading, the EnvironmentConfig azure-release-state, and asks for the entry to
// name the release the provider was told to run. A cluster without the checker
// has no such object, and the answer is Accepted.
internal static class AzureReadiness
{
    public const string StatePath = "/apis/apiextensions.crossplane.io/v1beta1/environmentconfigs/azure-release-state";

    public static AzureReading Read(JsonNode? app, Read state, DateTimeOffset now)
    {
        var wanted = app.At("spec", "forProvider", "tags", "Release").Text();
        if (wanted is null || app.At("status", "atProvider", "tags", "Release").Text() != wanted
            || app.Condition("LastAsyncOperation")?["status"].Text() == "False")
        {
            return Entry(app, state, now) is { } previous
                ? previous with { Verdict = AzureVerdict.Updating }
                : new(AzureVerdict.Updating);
        }

        if (state.Result == ReadResult.Missing)
        {
            return new(AzureVerdict.Accepted);
        }

        return Entry(app, state, now) is not { } entry
            ? new(Expired(Releases(state), now) ? AzureVerdict.Stale : AzureVerdict.Unknown, null, Releases(state).At("observedAt").Time())
            : entry;
    }

    // This app's entry in a reading that is still current, or null.
    private static AzureReading? Entry(JsonNode? app, Read state, DateTimeOffset now)
    {
        var releases = Releases(state);
        var name = app.At("metadata", "annotations", "crossplane.io/external-name").Text();
        if (name is null || releases is null || Expired(releases, now) || releases.At("observedAt").Time() is not { } at
            || releases.At("apps", name) is not JsonObject entry)
        {
            return null;
        }

        var ready = entry["readyRevision"].Text();
        var confirmed = entry["state"].Text() == "ready" && ready is not null && entry["latestRevision"].Text() == ready
            && entry["release"].Text() == app.At("spec", "forProvider", "tags", "Release").Text();
        return new(confirmed ? AzureVerdict.Ready : AzureVerdict.Accepted, ready, at);
    }

    private static JsonNode? Releases(Read state) => state.Body.At("data", "azureReleases");

    // The checker's own expiry and the contract's 5 minutes both have to hold.
    private static bool Expired(JsonNode? releases, DateTimeOffset now) =>
        releases is not null
            && (releases.At("expiresAt").Time() is not { } until || until <= now
                || releases.At("observedAt").Time() is not { } at || now - at > Status.StaleAfter);
}
