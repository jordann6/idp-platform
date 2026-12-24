using System.Text.Json.Nodes;

namespace StatusApi;

// Everything read for one service. A null node with its flag false means the
// read failed, which is unknown and never ok.
internal sealed record Observed(
    JsonNode Service, Read Application, Read Runtime, IReadOnlyList<JsonNode> TaskDefinitions,
    ControllerState Crossplane, ControllerState Provider, Read AzureState, DateTimeOffset At);

internal enum ControllerState { Running, Stopped, Unreadable }

// Turns what was observed into the contract. Pure, so every rule here is
// tested without a cluster.
internal static class Status
{
    public static readonly TimeSpan StaleAfter = TimeSpan.FromMinutes(5);

    public static string? CloudOf(JsonNode? service) =>
        service.At("spec", "crossplane", "compositionSelector", "matchLabels", "platform.jordandesigns.io/cloud").Text();

    public static ServiceStatus Build(string team, string name, Observed seen, IEnumerable<string> maskLiterals)
    {
        var service = seen.Service;
        var spec = service["spec"];
        var cloud = CloudOf(service) ?? "";
        var mask = Mask.For(maskLiterals, [service, seen.Runtime.Body, .. seen.TaskDefinitions]);
        var runtime = RuntimeReader.Read(cloud, seen.Runtime.Body, seen.TaskDefinitions, seen.AzureState, seen.At);
        var requested = spec.At("image").Text().Digest();
        var release = ReleaseOf(seen, runtime, requested, mask);
        return new ServiceStatus(
            team, name, cloud,
            spec.At("environment").Text() ?? "dev",
            mask.Text(spec.At("owner").Text()),
            seen.At,
            mask.Link(service.At("status", "url").Text()),
            release,
            new Signals(
                Gitops(seen.Application, name, seen.At, mask),
                Infrastructure(service, seen, mask),
                Health(seen, runtime, release),
                spec.At("databaseRef", "name").Text() is null ? null : Database(service, seen, mask)),
            Links(seen.Application, team, mask));
    }

    private static Release ReleaseOf(Observed seen, Runtime runtime, string? requested, Mask mask)
    {
        Release Say(ReleaseState state, Confirmation confirmation, string reason, string message) =>
            // DeployPullRequest and MergedAt are not in the cluster (ADR-0031).
            new(requested, runtime.ServingDigest, mask.Text(runtime.ServingRevision) is { Length: > 0 } r ? r : null,
                state, confirmation, reason, message, null, null);

        if (Down(seen) is { } down)
        {
            return Say(ReleaseState.Unknown, Confirmation.None, down.Reason, down.Message);
        }

        if (seen.Runtime.Result == ReadResult.Unreadable)
        {
            return Say(ReleaseState.Unknown, Confirmation.None, "RuntimeUnreadable", "The runtime's state could not be read.");
        }

        var condition = seen.Service.Condition("ReleaseReady");
        var status = condition?["status"].Text();
        var reason = mask.Text(condition?["reason"].Text());
        var message = mask.Text(condition?["message"].Text());

        // A condition written for an older spec describes the previous release.
        if (Behind(seen.Service, condition))
        {
            return Say(ReleaseState.RollingOut, Confirmation.None, "AwaitingReconcile", "The platform has not processed the latest change yet.");
        }

        if (condition is null)
        {
            return Say(ReleaseState.RollingOut, Confirmation.None, "AwaitingRuntime", "The runtime has not been created yet.");
        }

        if (status != "True")
        {
            return reason switch
            {
                "RolloutFailed" => Say(ReleaseState.Failed, Confirmation.None, reason, message),
                "RollingOut" => Say(ReleaseState.RollingOut,
                    runtime.Azure?.Verdict == AzureVerdict.Accepted ? Confirmation.Accepted : Confirmation.None, reason, message),
                _ => Say(ReleaseState.Unknown, Confirmation.None, reason.Length > 0 ? reason : "UnknownReason", message),
            };
        }

        // The claim says Released. It is believed only when the runtime's own
        // state agrees, because for about 4 seconds on 2026-12-24 the claim
        // carried a new digest and the old Released.
        if (runtime.TemplateDigest is not null && runtime.TemplateDigest != requested)
        {
            return Say(ReleaseState.RollingOut, Confirmation.None, "AwaitingReconcile", "The runtime still has the previous digest.");
        }

        if (runtime.Azure?.Verdict is AzureVerdict.Unknown or AzureVerdict.Stale)
        {
            return Say(ReleaseState.Unknown, Confirmation.None, "ReadinessUnknown", "There is no current reading of whether this release is ready.");
        }

        if (runtime.Confirmation == Confirmation.Accepted)
        {
            return Say(ReleaseState.RollingOut, Confirmation.Accepted, "Accepted",
                "The cloud accepted this release. It has not confirmed that the new revision is ready.");
        }

        if (runtime.Confirmation != Confirmation.Ready)
        {
            return Say(ReleaseState.RollingOut, Confirmation.None, "AwaitingReady", "The runtime has not confirmed the new revision is ready.");
        }

        if (requested is null || runtime.ServingDigest is null)
        {
            return Say(ReleaseState.Unknown, Confirmation.None, "RunningDigestUnknown", "The running digest could not be read, so the release is not confirmed.");
        }

        return Say(ReleaseState.Released, Confirmation.Ready, reason, message);
    }

    private static Signal Gitops(Read app, string name, DateTimeOffset now, Mask mask)
    {
        const string Source = "argocd";
        if (app.Result != ReadResult.Found)
        {
            return new(SignalState.Unknown, app.Result == ReadResult.Missing ? "ApplicationMissing" : "SourceUnreadable",
                "The team's Argo CD Application could not be read.", Source, null);
        }

        var status = app.Body.At("status");
        if (status.At("reconciledAt").Time() is not { } at)
        {
            return new(SignalState.Unknown, "NeverCompared", "Argo CD has not compared this team's claims yet.", Source, null);
        }

        if (now - at > StaleAfter)
        {
            return new(SignalState.Stale, "NotComparedRecently", "Argo CD last compared this team's claims more than 5 minutes ago.", Source, at);
        }

        if (status.At("operationState", "phase").Text() is "Failed" or "Error")
        {
            return new(SignalState.Failed, "SyncFailed", mask.Text(status.At("operationState", "message").Text()), Source, at);
        }

        var tracked = status.At("resources").Items().FirstOrDefault(r =>
            r["group"].Text() == "platform.jordandesigns.io" && r["kind"].Text() == "WebService" && r["name"].Text() == name);
        return tracked?["status"].Text() switch
        {
            "Synced" => new(SignalState.Ok, "Synced", "", Source, at),
            "OutOfSync" => new(SignalState.Progressing, "OutOfSync", "The claim in git is not applied yet.", Source, at),
            null => new(SignalState.Unknown, "NotTracked", "Argo CD does not track this service.", Source, at),
            _ => new(SignalState.Unknown, "SyncUnknown", "Argo CD could not compare this service.", Source, at),
        };
    }

    private static Signal Infrastructure(JsonNode service, Observed seen, Mask mask)
    {
        const string Source = "crossplane";
        if (Down(seen) is { } down)
        {
            return new(SignalState.Unknown, down.Reason, down.Message, Source, null);
        }

        var synced = service.Condition("Synced");
        var ready = service.Condition("Ready");
        if (synced?["status"].Text() == "False")
        {
            return new(SignalState.Failed, Reason(synced, mask), mask.Text(synced["message"].Text()), Source, seen.At);
        }

        if (synced?["status"].Text() != "True" || Behind(service, synced) || Behind(service, ready))
        {
            return new(SignalState.Progressing, "AwaitingReconcile", "The platform has not processed the latest change yet.", Source, seen.At);
        }

        return ready?["status"].Text() switch
        {
            "True" => new(SignalState.Ok, Reason(ready, mask), mask.Text(ready["message"].Text()), Source, seen.At),
            "False" => new(SignalState.Progressing, Reason(ready, mask), mask.Text(ready["message"].Text()), Source, seen.At),
            _ => new(SignalState.Unknown, "NoReadyCondition", "", Source, seen.At),
        };
    }

    // Whether something confirmed ready is serving, apart from whether the
    // latest release worked.
    private static Signal Health(Observed seen, Runtime runtime, Release release)
    {
        const string Source = "runtime";
        if (Down(seen) is { } down)
        {
            return new(SignalState.Unknown, down.Reason, down.Message, Source, null);
        }

        if (seen.Runtime.Result == ReadResult.Unreadable)
        {
            return new(SignalState.Unknown, "RuntimeUnreadable", "The runtime's state could not be read.", Source, null);
        }

        // Azure's readiness has a time of its own, the checker's.
        var at = runtime.Azure is null ? seen.At : runtime.Azure.ObservedAt;
        if (runtime.Azure?.Verdict == AzureVerdict.Stale)
        {
            return new(SignalState.Stale, "ReadinessStale", "Readiness was last read more than 5 minutes ago.", Source, at);
        }

        if (release.State == ReleaseState.Released)
        {
            return new(SignalState.Ok, "RevisionReady", "", Source, at);
        }

        if (runtime.ServingRevision is not null)
        {
            return new(SignalState.Ok, runtime.ServingDigest is not null && runtime.ServingDigest == release.RequestedDigest ? "RevisionServing" : "PreviousRevisionServing", "", Source, at);
        }

        return runtime.Azure is not null && (at is null || runtime.Azure.Verdict == AzureVerdict.Unknown)
            ? new(SignalState.Unknown, "NoReadinessSource", "There is no reading of whether this service is ready.", Source, null)
            : release.State == ReleaseState.Failed
                ? new(SignalState.Failed, "NoReadyRevision", "No revision has become ready.", Source, at)
                : new(SignalState.Progressing, "NoReadyRevision", "No revision has become ready yet.", Source, at);
    }

    private static Signal Database(JsonNode service, Observed seen, Mask mask)
    {
        const string Source = "crossplane";
        if (Down(seen) is { } down)
        {
            return new(SignalState.Unknown, down.Reason, down.Message, Source, null);
        }

        var binding = service.At("status", "binding");
        return binding.At("state").Text() switch
        {
            "Bound" => new(SignalState.Ok, "Bound", "", Source, seen.At),
            "Pending" => new(SignalState.Progressing, "Pending", mask.Text(binding.At("reason").Text()), Source, seen.At),
            _ => new(SignalState.Unknown, "NoBindingStatus", "The binding has not been reported.", Source, seen.At),
        };
    }

    // A stopped controller leaves its last conditions in place, so they would
    // read as current. Crossplane records no time of last look, so whether the
    // controller runs is the only evidence there is.
    private static (string Reason, string Message)? Down(Observed seen) =>
        seen.Crossplane == ControllerState.Stopped || seen.Provider == ControllerState.Stopped
            ? ("ControllerStopped", "The platform controller for this service is not running, so its last state may be out of date.")
            : seen.Crossplane == ControllerState.Unreadable || seen.Provider == ControllerState.Unreadable
                ? ("ControllerUnreadable", "Whether the platform controller is running could not be read.")
                : null;

    private static bool Behind(JsonNode service, JsonNode? condition) =>
        condition.At("observedGeneration").Number() is { } seen
            && service.At("metadata", "generation").Number() is { } current && seen < current;

    private static string Reason(JsonNode condition, Mask mask) =>
        mask.Text(condition["reason"].Text()) is { Length: > 0 } r ? r : "NoReason";

    private static Dictionary<string, string> Links(Read app, string team, Mask mask)
    {
        var links = new Dictionary<string, string>();
        var source = app.Body.At("spec", "source");
        if (source.At("repoURL").Text() is { } repo && source.At("path").Text() is { } path
            && repo.StartsWith("https://github.com/", StringComparison.Ordinal)
            && mask.Link($"{(repo.EndsWith(".git", StringComparison.Ordinal) ? repo[..^4] : repo)}/tree/{source.At("targetRevision").Text() ?? "HEAD"}/{path}") is { } link
            && path == $"claims/{team}")
        {
            links["claims"] = link;
        }

        return links;
    }
}
