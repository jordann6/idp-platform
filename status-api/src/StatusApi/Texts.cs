namespace StatusApi;

// Every reason this API can answer, with its one message. A controller's own
// message can hold a rejected value, a password or an account ID, so none is
// passed on. The claim itself has the full text.
internal static class Texts
{
    private static readonly Dictionary<string, string> Messages = new(StringComparer.Ordinal)
    {
        // release
        ["Released"] = "The cloud confirmed that this release is ready.",
        ["RolloutFailed"] = "The new release did not become ready. Deploy another digest to recover.",
        ["RollingOut"] = "The new release is rolling out.",
        ["Accepted"] = "The cloud accepted this release. Nothing has confirmed that it is ready.",
        ["AwaitingReconcile"] = "The platform has not processed the latest change yet.",
        ["AwaitingRuntime"] = "The runtime has not been created yet.",
        ["AwaitingReady"] = "The runtime has not confirmed that the new release is ready.",
        ["CloudUnknown"] = "The claim names no cloud of this platform.",
        ["NotReconciled"] = "The platform could not process the latest change, so the state of the release is not known.",
        ["ReadinessUnknown"] = "There is no current reading of whether this release is ready.",
        ["RunningDigestUnknown"] = "The running digest could not be read, so the release is not confirmed.",
        ["RuntimeUnreadable"] = "The runtime's state could not be read.",
        // controllers
        ["ControllerStopped"] = "The platform controller for this service is not running, so its last state may be out of date.",
        ["ControllerUnreadable"] = "Whether the platform controller is running could not be read.",
        // gitops
        ["ApplicationMissing"] = "The team has no Argo CD Application.",
        ["SourceUnreadable"] = "The team's Argo CD Application could not be read.",
        ["NeverCompared"] = "Argo CD has not compared this team's claims yet.",
        ["NotComparedRecently"] = "Argo CD last compared this team's claims more than 5 minutes ago.",
        ["SyncFailed"] = "Argo CD could not apply this team's claims.",
        ["Synced"] = "",
        ["OutOfSync"] = "The claim in git is not applied yet.",
        ["NotTracked"] = "Argo CD does not track this service.",
        ["SyncUnknown"] = "Argo CD could not compare this service.",
        // infrastructure
        ["Available"] = "",
        ["ReconcileError"] = "The platform could not apply this service. The claim's Synced condition says why.",
        ["ReconcilePaused"] = "The platform is paused for this service.",
        ["Creating"] = "Some of this service's resources are not ready yet.",
        ["Deleting"] = "This service is being deleted.",
        ["Unavailable"] = "Some of this service's resources are not available.",
        ["NoReadyCondition"] = "The platform has not reported on this service's resources.",
        // health
        ["RevisionReady"] = "",
        ["PreviousRevisionServing"] = "The last revision confirmed ready is not the requested release.",
        ["NoReadinessSource"] = "Nothing in this cluster reads whether this service is ready.",
        ["ReadinessStale"] = "Readiness was last read more than 5 minutes ago.",
        ["NoReadyRevision"] = "No revision is confirmed ready.",
        // database
        ["Bound"] = "",
        ["Pending"] = "The service is not running with its database's current credentials yet.",
        ["NoBindingStatus"] = "The binding has not been reported.",
    };

    public static IEnumerable<string> Reasons => Messages.Keys;

    public static string Of(string reason) => Messages[reason];

    // A controller's reason, only when it is one of the few expected here.
    public static string Known(string? reason, string otherwise, params ReadOnlySpan<string> expected) =>
        reason is not null && expected.Contains(reason) ? reason : otherwise;
}
