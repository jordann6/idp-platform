using System.Text.Json.Nodes;

namespace StatusApi;

internal enum Verdict
{
    // The provider has not finished handing this release to the cloud.
    Updating,
    // The cloud took it, and nothing has confirmed that it is ready.
    Accepted,
    Ready,
    Failed,
    // There is a checker, but no reading of this app that can be used.
    Unknown,
}

internal enum ReadingState
{
    None,
    Current,
    // Current, but it does not say what serves while the release goes on.
    InProgress,
    Unknown,
    Stale,
}

// Serving is the revision last confirmed ready, or null when nothing confirms
// one. ObservedAt is when the source looked, or null when it does not say.
internal sealed record Readiness(Verdict Verdict, ReadingState Reading, string? Serving, DateTimeOffset? ObservedAt)
{
    // The verdict on a release the provider has handed over.
    public static Verdict WithoutEntry(ReadingState reading) => reading == ReadingState.None ? Verdict.Accepted : Verdict.Unknown;
}

// What a readiness checker wrote, once it is known to be current. Both the
// Azure and the AWS checker write observedAt, expiresAt and one entry per app
// to an EnvironmentConfig.
internal sealed record Reading(ReadingState State, JsonNode? Releases, DateTimeOffset? ObservedAt)
{
    public static string Path(string name) => $"/apis/apiextensions.crossplane.io/v1beta1/environmentconfigs/{name}";

    public static Reading Open(Read state, string key, DateTimeOffset now)
    {
        // No object means a cluster without this checker.
        if (state.Result == ReadResult.Missing)
        {
            return new(ReadingState.None, null, null);
        }

        var releases = state.Body.At("data", key);
        if (releases.At("observedAt").Time() is not { } at || releases.At("expiresAt").Time() is not { } until)
        {
            return new(ReadingState.Unknown, null, null);
        }

        if (until <= now || now - at > Status.StaleAfter)
        {
            return new(ReadingState.Stale, null, at);
        }

        // Further ahead than a checker ever writes means a clock was set back,
        // so how old the reading is cannot be told.
        return at > now + TimeSpan.FromMinutes(1) || until > now + Status.StaleAfter + TimeSpan.FromMinutes(1)
            ? new(ReadingState.Unknown, null, null)
            : new(ReadingState.Current, releases, at);
    }
}
