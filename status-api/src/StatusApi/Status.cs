using System.Text.Json.Nodes;

namespace StatusApi;

// Everything read for one service.
internal sealed record Observed(
    JsonNode Service, Read Application, Read Runtime, AwsParts Aws, Read Checker,
    ControllerState Crossplane, ControllerState Provider, DateTimeOffset At);

internal enum ControllerState { Running, Stopped, Unreadable }

// Turns what was observed into the contract. Pure, so every rule here is
// tested without a cluster.
internal static class Status
{
    public static readonly TimeSpan StaleAfter = TimeSpan.FromMinutes(5);

    // Admission refuses a claim without one of the three. One that got past it
    // must not make the whole list break the contract.
    public static string CloudOf(JsonNode? service) =>
        service.At("spec", "crossplane", "compositionSelector", "matchLabels", "platform.jordandesigns.io/cloud").Text()
            is { } cloud && CloudKind.For(cloud) is not null ? cloud : UnknownCloud;

    private const string UnknownCloud = "unknown";

    public static ServiceStatus Build(string team, string name, Observed seen, Safe safe)
    {
        var service = seen.Service;
        var spec = service["spec"];
        var cloud = CloudOf(service);
        var runtime = RuntimeReader.Read(cloud, service, seen.Runtime.Body, seen.Aws, seen.Checker, seen.At);
        var release = ReleaseOf(seen, runtime, spec.At("image").Text().Digest(), safe);
        return new ServiceStatus(
            team, name, cloud, spec.At("environment").Text() ?? "dev", safe.Owner(spec.At("owner").Text()), seen.At,
            safe.Link(service.At("status", "url").Text()),
            release,
            new Signals(
                Gitops(seen.Application, name, seen.At),
                Infrastructure(seen, release),
                Health(seen, runtime, release),
                spec.At("databaseRef", "name").Text() is null ? null : Database(seen, release)),
            Links(seen.Application, team, safe));
    }

    private static Release ReleaseOf(Observed seen, Runtime runtime, string? requested, Safe safe)
    {
        var verdict = runtime.Readiness.Verdict;
        Release Say(ReleaseState state, string reason, Confirmation confirmation = Confirmation.None) =>
            // DeployPullRequest and MergedAt are not in the cluster (ADR-0031).
            new(requested, runtime.ServingDigest, safe.Revision(runtime.Readiness.Serving), state, confirmation, reason, Texts.Of(reason), null, null);

        if (Down(seen) is { } down)
        {
            return Say(ReleaseState.Unknown, down);
        }

        // The conditions of the last release stay on a claim that is going away.
        if (seen.Service.Deleting())
        {
            return Say(ReleaseState.Unknown, "Deleting");
        }

        if (CloudOf(seen.Service) == UnknownCloud)
        {
            return Say(ReleaseState.Unknown, "CloudUnknown");
        }

        // ReleaseReady carries no generation of its own. Crossplane writes it
        // in the same update as Synced, so Synced says which spec it is about.
        if (Behind(seen.Service))
        {
            return Say(ReleaseState.RollingOut, "AwaitingReconcile");
        }

        if (!Reconciled(seen.Service))
        {
            return Say(ReleaseState.Unknown, "NotReconciled");
        }

        if (seen.Runtime.Result == ReadResult.Unreadable || (seen.Runtime.Result == ReadResult.Found && runtime.Unread))
        {
            return Say(ReleaseState.Unknown, "RuntimeUnreadable");
        }

        if (seen.Service.Condition("ReleaseReady") is not { } condition)
        {
            return Say(ReleaseState.RollingOut, "AwaitingRuntime");
        }

        if (verdict == Verdict.Failed)
        {
            return Say(ReleaseState.Failed, FailureCause.Of(seen.Service));
        }

        if (condition["status"].Text() != "True")
        {
            return condition["reason"].Text() switch
            {
                "RolloutFailed" => Say(ReleaseState.Failed, FailureCause.Of(seen.Service)),
                "RollingOut" => Say(ReleaseState.RollingOut, "RollingOut", verdict == Verdict.Accepted ? Confirmation.Accepted : Confirmation.None),
                _ => Say(ReleaseState.Unknown, "ReadinessUnknown"),
            };
        }

        // The claim says Released. It is believed only when the runtime's own
        // state agrees, because for about 4 seconds on 2026-12-24 the claim
        // carried a new digest and the old Released.
        if (runtime.TemplateDigest is not null && runtime.TemplateDigest != requested)
        {
            return Say(ReleaseState.RollingOut, "AwaitingReconcile");
        }

        return verdict switch
        {
            Verdict.Unknown => Say(ReleaseState.Unknown, "ReadinessUnknown"),
            Verdict.Accepted => Say(ReleaseState.RollingOut, "Accepted", Confirmation.Accepted),
            Verdict.Ready when requested is null || runtime.ServingDigest != requested => Say(ReleaseState.Unknown, "RunningDigestUnknown"),
            Verdict.Ready => Say(ReleaseState.Released, "Released", Confirmation.Ready),
            _ => Say(ReleaseState.RollingOut, "AwaitingReady"),
        };
    }

    private static Signal Say(string source, SignalState state, string reason, DateTimeOffset? at = null) =>
        new(state, reason, Texts.Of(reason), source, at);

    private static Signal Gitops(Read app, string name, DateTimeOffset now)
    {
        const string Source = "argocd";
        if (app.Result != ReadResult.Found)
        {
            return Say(Source, SignalState.Unknown, app.Result == ReadResult.Missing ? "ApplicationMissing" : "SourceUnreadable");
        }

        var status = app.Body.At("status");
        if (status.At("reconciledAt").Time() is not { } at)
        {
            return Say(Source, SignalState.Unknown, "NeverCompared");
        }

        if (now - at > StaleAfter)
        {
            return Say(Source, SignalState.Stale, "NotComparedRecently", at);
        }

        if (status.At("operationState", "phase").Text() is "Failed" or "Error")
        {
            return Say(Source, SignalState.Failed, "SyncFailed", at);
        }

        var tracked = status.At("resources").Items().FirstOrDefault(r =>
            r["group"].Text() == "platform.jordandesigns.io" && r["kind"].Text() == "WebService" && r["name"].Text() == name);
        return tracked?["status"].Text() switch
        {
            "Synced" => Say(Source, SignalState.Ok, "Synced", at),
            "OutOfSync" => Say(Source, SignalState.Progressing, "OutOfSync", at),
            null => Say(Source, SignalState.Unknown, "NotTracked", at),
            _ => Say(Source, SignalState.Unknown, "SyncUnknown", at),
        };
    }

    // Crossplane records when a condition changed and not when it last looked,
    // so this signal and the database one have no observedAt.
    private static Signal Infrastructure(Observed seen, Release release)
    {
        const string Source = "crossplane";
        if (Down(seen) is { } down)
        {
            return Say(Source, SignalState.Unknown, down);
        }

        if (seen.Service.Deleting())
        {
            return Say(Source, SignalState.Progressing, "Deleting");
        }

        if (Behind(seen.Service))
        {
            return Say(Source, SignalState.Progressing, "AwaitingReconcile");
        }

        if (!Reconciled(seen.Service))
        {
            var why = Texts.Known(seen.Service.Condition("Synced")?["reason"].Text(), "ReconcileError", "ReconcilePaused");
            return Say(Source, why == "ReconcilePaused" ? SignalState.Unknown : SignalState.Failed, why);
        }

        var ready = seen.Service.Condition("Ready");
        return ready?["status"].Text() switch
        {
            "True" => Say(Source, SignalState.Ok, "Available"),
            // The Compositions hold Ready back until the release is ready, so
            // after a failed one nothing is known to be progressing.
            "False" when release.State == ReleaseState.Failed => Say(Source, SignalState.Unknown, "NotReadyAfterFailedRelease"),
            "False" => Say(Source, SignalState.Progressing, Texts.Known(ready["reason"].Text(), "Creating", "Deleting", "Unavailable")),
            _ => Say(Source, SignalState.Unknown, "NoReadyCondition"),
        };
    }

    // Whether something confirmed ready is serving, apart from whether the
    // latest release worked. It never follows from the claim's conditions.
    private static Signal Health(Observed seen, Runtime runtime, Release release)
    {
        const string Source = "runtime";
        var readiness = runtime.Readiness;
        if (Down(seen) is { } down)
        {
            return Say(Source, SignalState.Unknown, down);
        }

        if (seen.Service.Deleting())
        {
            return Say(Source, SignalState.Progressing, "Deleting");
        }

        if (CloudOf(seen.Service) == UnknownCloud)
        {
            return Say(Source, SignalState.Unknown, "CloudUnknown");
        }

        if (seen.Runtime.Result == ReadResult.Missing)
        {
            return Say(Source, SignalState.Progressing, "AwaitingRuntime");
        }

        if (seen.Runtime.Result == ReadResult.Unreadable || runtime.Unread)
        {
            return Say(Source, SignalState.Unknown, "RuntimeUnreadable");
        }

        return readiness.Reading switch
        {
            ReadingState.None => Say(Source, SignalState.Unknown, "NoReadinessSource"),
            ReadingState.Unknown => Say(Source, SignalState.Unknown, "ReadinessUnknown"),
            ReadingState.InProgress => Say(Source, SignalState.Progressing, "NoReadyRevision", readiness.ObservedAt),
            ReadingState.Stale => Say(Source, SignalState.Stale, "ReadinessStale", readiness.ObservedAt),
            _ when readiness.Serving is not null => Say(Source, SignalState.Ok,
                release.State == ReleaseState.Released ? "RevisionReady" : "PreviousRevisionServing", readiness.ObservedAt),
            _ => Say(Source, release.State == ReleaseState.Failed ? SignalState.Failed : SignalState.Progressing, "NoReadyRevision", readiness.ObservedAt),
        };
    }

    private static Signal Database(Observed seen, Release release)
    {
        const string Source = "crossplane";
        if (Down(seen) is { } down)
        {
            return Say(Source, SignalState.Unknown, down);
        }

        if (seen.Service.Deleting())
        {
            return Say(Source, SignalState.Progressing, "Deleting");
        }

        if (Behind(seen.Service))
        {
            return Say(Source, SignalState.Progressing, "AwaitingReconcile");
        }

        if (!Reconciled(seen.Service))
        {
            return Say(Source, SignalState.Unknown, "NotReconciled");
        }

        var binding = seen.Service.At("status", "binding");
        return binding.At("database").Text() != seen.Service.At("spec", "databaseRef", "name").Text()
            ? Say(Source, SignalState.Unknown, "NoBindingStatus")
            : binding.At("state").Text() switch
            {
                "Bound" => Say(Source, SignalState.Ok, "Bound"),
                // Pending says only that the current credentials are not
                // confirmed in use, which every rollout also causes.
                "Pending" => release.State switch
                {
                    ReleaseState.Failed => Say(Source, SignalState.Unknown, "BindingAfterFailedRelease"),
                    ReleaseState.Unknown => Say(Source, SignalState.Unknown, "BindingUnconfirmed"),
                    _ => Say(Source, SignalState.Progressing, "Pending"),
                },
                _ => Say(Source, SignalState.Unknown, "NoBindingStatus"),
            };
    }

    // A stopped controller leaves its last conditions in place, so they would
    // read as current.
    private static string? Down(Observed seen) =>
        seen.Crossplane == ControllerState.Stopped || seen.Provider == ControllerState.Stopped ? "ControllerStopped"
            : seen.Crossplane == ControllerState.Unreadable || seen.Provider == ControllerState.Unreadable ? "ControllerUnreadable"
            : null;

    // Crossplane sets observedGeneration on Synced and Ready and not on the
    // conditions a function writes. Without it nothing says which spec the
    // status belongs to, so that counts as behind too.
    private static bool Behind(JsonNode service) =>
        service.Condition("Synced").At("observedGeneration").Number() is not { } seen
            || service.At("metadata", "generation").Number() is not { } current || seen < current;

    private static bool Reconciled(JsonNode service) => service.Condition("Synced")?["status"].Text() == "True";

    private static Dictionary<string, string> Links(Read app, string team, Safe safe)
    {
        var links = new Dictionary<string, string>();
        var source = app.Body.At("spec", "source");
        if (source.At("repoURL").Text() is { } repo && source.At("path").Text() == $"claims/{team}"
            && repo.StartsWith("https://github.com/", StringComparison.Ordinal)
            && safe.Link($"{(repo.EndsWith(".git", StringComparison.Ordinal) ? repo[..^4] : repo)}/tree/{source.At("targetRevision").Text() ?? "HEAD"}/claims/{team}") is { } link)
        {
            links["claims"] = link;
        }

        return links;
    }
}
