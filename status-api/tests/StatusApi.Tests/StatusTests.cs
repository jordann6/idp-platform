using System.Net;
using System.Text.Json.Nodes;

namespace StatusApi.Tests;

public sealed class StatusTests
{
    private static string At(JsonNode? node, params string[] path)
    {
        foreach (var key in path)
        {
            node = node![key];
        }

        return node?.ToString() ?? "null";
    }

    private static string Signal(JsonNode s, string name) => At(s, "signals", name, "state");

    private static async Task<string> ReleaseAsync(FakeCluster cluster)
    {
        var s = await cluster.StatusAsync();
        return $"{At(s, "release", "state")} {At(s, "release", "confirmation")}";
    }

    private static JsonNode AtProvider(FakeCluster cluster) => cluster.Runtime["status"]!["atProvider"]!;

    // state and confirmation, infrastructure, health
    [Theory]
    [InlineData("aws-released", "released ready", "ok", "ok")]
    [InlineData("aws-rolling", "rolling-out none", "progressing", "unknown")]
    [InlineData("aws-failed", "failed none", "progressing", "unknown")]
    [InlineData("aws-first-failed", "failed none", "progressing", "failed")]
    [InlineData("aws-rolled-back", "failed none", "progressing", "progressing")]
    [InlineData("aws-other-reading", "rolling-out accepted", "progressing", "ok")]
    [InlineData("aws-stale", "unknown none", "progressing", "stale")]
    [InlineData("aws-missing", "unknown none", "progressing", "unknown")]
    [InlineData("gcp-released", "released ready", "ok", "ok")]
    [InlineData("gcp-rolling", "rolling-out none", "progressing", "ok")]
    [InlineData("gcp-failed", "failed none", "progressing", "ok")]
    [InlineData("azure-accepted", "rolling-out accepted", "ok", "unknown")]
    [InlineData("azure-released", "released ready", "ok", "ok")]
    [InlineData("azure-pending", "rolling-out accepted", "progressing", "ok")]
    [InlineData("azure-behind", "rolling-out accepted", "progressing", "ok")]
    [InlineData("azure-aba", "rolling-out accepted", "progressing", "ok")]
    [InlineData("azure-no-revision-name", "rolling-out accepted", "progressing", "ok")]
    [InlineData("azure-never-ready", "failed none", "progressing", "ok")]
    [InlineData("azure-update-failed", "failed none", "progressing", "failed")]
    [InlineData("azure-stale", "unknown none", "progressing", "stale")]
    [InlineData("azure-far-ahead", "unknown none", "progressing", "unknown")]
    [InlineData("azure-missing", "unknown none", "progressing", "unknown")]
    [InlineData("azure-rolling", "rolling-out none", "progressing", "unknown")]
    [InlineData("azure-failed", "failed none", "progressing", "unknown")]
    public async Task Each_recorded_release_keeps_its_signals_apart(string recording, string release, string infrastructure, string health)
    {
        using var cluster = new FakeCluster(recording);
        var s = await cluster.StatusAsync();
        Assert.Equal(release, $"{At(s, "release", "state")} {At(s, "release", "confirmation")}");
        Assert.Equal((infrastructure, health), (Signal(s, "infrastructure"), Signal(s, "health")));
        Assert.Equal("ok", Signal(s, "gitops"));
        Assert.Equal(recording.Split('-')[0], At(s, "cloud"));
        Assert.Equal(recording.StartsWith("gcp", StringComparison.Ordinal), s["signals"]!.AsObject().ContainsKey("database"));
    }

    // Crossplane puts no generation on ReleaseReady, so only Synced says that
    // the conditions are about an older spec.
    [Theory]
    [InlineData("aws-released")]
    [InlineData("azure-released")]
    [InlineData("gcp-released")]
    public async Task A_spec_change_that_is_not_reconciled_is_never_released(string recording)
    {
        using var cluster = new FakeCluster(recording);
        Assert.Equal("released ready", await ReleaseAsync(cluster));
        Assert.Null(cluster.Condition("ReleaseReady")["observedGeneration"]);
        cluster.Service["metadata"]!["generation"] = 4;
        cluster.Service["spec"]!["env"] = new JsonObject { ["LEVEL"] = "debug" };
        var s = await cluster.StatusAsync();
        Assert.Equal(("rolling-out", "AwaitingReconcile"), (At(s, "release", "state"), At(s, "release", "reason")));
        Assert.Equal("progressing", Signal(s, "infrastructure"));
        Assert.Equal(recording == "gcp-released" ? "progressing" : "absent", s["signals"]!["database"] is null ? "absent" : Signal(s, "database"));

        cluster.Condition("Synced").AsObject().Remove("observedGeneration");
        cluster.Service["metadata"]!["generation"] = 3;
        Assert.Equal("rolling-out none", await ReleaseAsync(cluster));
    }

    [Fact]
    public async Task Another_database_than_the_bound_one_is_not_bound()
    {
        using var cluster = new FakeCluster("gcp-released");
        Assert.Equal("ok", Signal(await cluster.StatusAsync(), "database"));
        cluster.Service["spec"]!["databaseRef"]!["name"] = "billing";
        Assert.Equal("unknown", Signal(await cluster.StatusAsync(), "database"));
    }

    [Theory]
    [InlineData("gcp-released")]
    [InlineData("azure-released")]
    public async Task A_claim_that_failed_to_reconcile_keeps_no_old_Released(string recording)
    {
        using var cluster = new FakeCluster(recording);
        cluster.Condition("Synced")["status"] = "False";
        cluster.Condition("Synced")["reason"] = "ReconcileError";
        var s = await cluster.StatusAsync();
        Assert.Equal(("unknown", "NotReconciled"), (At(s, "release", "state"), At(s, "release", "reason")));
        Assert.Equal("failed", Signal(s, "infrastructure"));
    }

    [Theory]
    [InlineData("aws-released")]
    [InlineData("gcp-released")]
    [InlineData("azure-accepted")]
    [InlineData("azure-released")]
    public async Task A_new_digest_beside_an_old_Released_is_never_released(string recording)
    {
        using var cluster = new FakeCluster(recording);
        cluster.Service["spec"]!["image"] = "ghcr.io/x/y@sha256:" + new string('b', 64);
        Assert.Equal("rolling-out none", await ReleaseAsync(cluster));
    }

    [Fact]
    public async Task Gcp_is_ready_only_when_cloud_run_settled_on_the_newest_revision()
    {
        using var cluster = new FakeCluster("gcp-released");
        AtProvider(cluster)["reconciling"] = true;
        Assert.Equal("rolling-out none", await ReleaseAsync(cluster));
        AtProvider(cluster)["reconciling"] = false;
        Assert.Equal("released ready", await ReleaseAsync(cluster));

        AtProvider(cluster)["terminalCondition"]![0]!["state"] = "CONDITION_FAILED";
        var s = await cluster.StatusAsync();
        Assert.Equal("rolling-out", At(s, "release", "state"));
        Assert.NotEqual("ok", Signal(s, "health"));
        AtProvider(cluster)["terminalCondition"]![0]!["state"] = "CONDITION_SUCCEEDED";

        AtProvider(cluster)["latestCreatedRevision"] = "projects/x/revisions/idp-team-data-web-a-00003-def";
        s = await cluster.StatusAsync();
        Assert.Equal("rolling-out", At(s, "release", "state"));
        Assert.Equal(("ok", "PreviousRevisionServing"), (Signal(s, "health"), At(s, "signals", "health", "reason")));
        Assert.Equal(("null", "idp-team-data-web-a-00002-abc"), (At(s, "release", "runningDigest"), At(s, "release", "runningRevision")));
    }

    [Fact]
    public async Task Azure_Released_counts_only_with_a_current_reading_of_that_revision()
    {
        // The old Composition's Released, once a checker exists that has not
        // reported.
        using var old = new FakeCluster("azure-accepted");
        old.AddEmptyState(AzureReadiness.State);
        Assert.Equal("unknown none", await ReleaseAsync(old));

        using var cluster = new FakeCluster("azure-released");
        var releases = cluster.AzureState!;
        var entry = releases["apps"]!["idp-team-ops-web-a"]!;
        async Task Becomes(string expected, Action change, Action undo)
        {
            change();
            Assert.Equal(expected, await ReleaseAsync(cluster));
            undo();
            Assert.Equal("released ready", await ReleaseAsync(cluster));
        }

        void Read(double minutesAgo, double minutesLeft) => FakeCluster.ReadAt(releases, TimeSpan.FromMinutes(minutesAgo), TimeSpan.FromMinutes(minutesLeft));
        await Becomes("unknown none", () => Read(1, 0), () => Read(1, 4));
        await Becomes("unknown none", () => Read(5.1, 4), () => Read(5, 0.1));
        await Becomes("unknown none", () => Read(-2, 4), () => Read(1, 4));
        await Becomes("unknown none", () => Read(1, 7), () => Read(1, 4));
        await Becomes("rolling-out accepted", () => entry["state"] = "pending", () => entry["state"] = "ready");
        await Becomes("failed none", () => entry["state"] = "failed", () => entry["state"] = "ready");
        await Becomes("failed none", () => entry["state"] = "not-ready", () => entry["state"] = "ready");
        await Becomes("rolling-out accepted", () => entry["release"] = "aaaaaaaaaaaa", () => entry["release"] = "ea815373f321");
        await Becomes("rolling-out accepted", () => entry["readyRevision"] = "idp-team-ops-web-a--0000001", () => entry["readyRevision"] = "idp-team-ops-web-a--0000002");
        await Becomes("rolling-out accepted", () => AtProvider(cluster)["latestRevisionName"] = "idp-team-ops-web-a--0000003",
            () => AtProvider(cluster)["latestRevisionName"] = "idp-team-ops-web-a--0000002");
        await Becomes("rolling-out accepted", () => AtProvider(cluster).AsObject().Remove("latestRevisionName"),
            () => AtProvider(cluster)["latestRevisionName"] = "idp-team-ops-web-a--0000002");
        await Becomes("rolling-out none", () => AtProvider(cluster)["tags"]!["Release"] = "aaaaaaaaaaaa", () => AtProvider(cluster)["tags"]!["Release"] = "ea815373f321");

        var operation = cluster.Runtime["status"]!["conditions"]!.AsArray().Single(c => c!["type"]!.GetValue<string>() == "LastAsyncOperation")!;
        await Becomes("rolling-out none", () => operation["status"] = "False", () => operation["status"] = "True");

        cluster.Refuse(AzureReadiness.State);
        Assert.Equal("unknown none", await ReleaseAsync(cluster));
    }

    // Every reading here is what the real checker writes. The Service was told
    // to run revision 2, and the claim says Released throughout.
    [Theory]
    [InlineData("ready-2", "released ready", "ok", "idp-team-demo-web-a:2")]
    [InlineData("ready-2-after-1-failed", "released ready", "ok", "idp-team-demo-web-a:2")]
    [InlineData("ready-1", "rolling-out accepted", "ok", "idp-team-demo-web-a:1")]
    [InlineData("ready-1-after-3-failed", "rolling-out accepted", "ok", "idp-team-demo-web-a:1")]
    [InlineData("pending-2", "rolling-out accepted", "progressing", "null")]
    [InlineData("pending-2-after-1-failed", "rolling-out accepted", "progressing", "null")]
    [InlineData("deleting-2", "rolling-out accepted", "progressing", "null")]
    [InlineData("failed-2", "failed none", "failed", "null")]
    [InlineData("not-ready-2", "failed none", "progressing", "null")]
    [InlineData("rolling-back-to-1", "failed none", "progressing", "null")]
    [InlineData("rolled-back-to-1", "failed none", "ok", "idp-team-demo-web-a:1")]
    [InlineData("not-listed", "unknown none", "unknown", "null")]
    public async Task Aws_follows_the_checkers_reading_of_the_requested_task_definition(string reading, string release, string health, string revision)
    {
        using var cluster = new FakeCluster("aws-released");
        cluster.UseAwsReading(reading);
        var s = await cluster.StatusAsync();
        Assert.Equal((release, health), ($"{At(s, "release", "state")} {At(s, "release", "confirmation")}", Signal(s, "health")));
        Assert.Equal(revision, At(s, "release", "runningRevision"));
        // The digest of revision 1 is read from its own task definition.
        Assert.Equal(revision == "null", At(s, "release", "runningDigest") == "null");
    }

    [Fact]
    public async Task Aws_needs_a_current_reading_that_agrees_with_itself()
    {
        using var cluster = new FakeCluster("aws-released");
        var releases = cluster.UseAwsReading("ready-2");
        releases["services"]!["idp-team-demo-web-a"]!["rolloutState"] = "IN_PROGRESS";
        Assert.Equal("rolling-out accepted", await ReleaseAsync(cluster));

        releases = cluster.UseAwsReading("ready-2");
        FakeCluster.ReadAt(releases, TimeSpan.FromMinutes(1), TimeSpan.Zero);
        var s = await cluster.StatusAsync();
        Assert.Equal(("unknown", "stale"), (At(s, "release", "state"), Signal(s, "health")));

        // A failure in a reading that ran out says nothing either.
        releases = cluster.UseAwsReading("failed-2");
        FakeCluster.ReadAt(releases, TimeSpan.FromMinutes(1), TimeSpan.Zero);
        Assert.Equal("unknown none", await ReleaseAsync(cluster));

        cluster.AddEmptyState(AwsReadiness.State);
        Assert.Equal("unknown none", await ReleaseAsync(cluster));

        // Without the checker nothing tells a first release that waited from
        // one that did not, whatever the provider's own setting says.
        cluster.RemoveState(AwsReadiness.State);
        cluster.Runtime["spec"]!["forProvider"]!["waitForSteadyState"] = true;
        Assert.Equal("rolling-out accepted", await ReleaseAsync(cluster));
    }

    [Fact]
    public async Task Aws_is_not_released_after_an_operation_that_failed()
    {
        using var cluster = new FakeCluster("aws-released");
        cluster.UseAwsReading("ready-2");
        cluster.Runtime["status"]!["conditions"]!.AsArray().Single(c => c!["type"]!.GetValue<string>() == "LastAsyncOperation")!["status"] = "False";
        Assert.Equal("rolling-out none", await ReleaseAsync(cluster));
    }

    // While the next task definition is being registered the Service still
    // names the one before it, and so does that one's failure.
    [Theory]
    [InlineData("failed-2")]
    [InlineData("rolled-back-to-1")]
    [InlineData("ready-2")]
    public async Task Aws_does_not_give_a_new_release_the_last_ones_result(string reading)
    {
        using var cluster = new FakeCluster("aws-released");
        cluster.UseAwsReading(reading);
        var next = cluster.TaskDefinitions.Last().DeepClone();
        next["metadata"]!["name"] = "web-a-next";
        next["status"] = new JsonObject();
        cluster.TaskDefinitions.First().Parent!.AsArray().Add(next);
        cluster.Service["spec"]!["crossplane"]!["resourceRefs"]!.AsArray().Single(r => r!["kind"]!.GetValue<string>() == "TaskDefinition")!["name"] = "web-a-next";
        cluster.Condition("ReleaseReady")["status"] = "False";
        cluster.Condition("ReleaseReady")["reason"] = "RollingOut";
        Assert.Equal("rolling-out none", await ReleaseAsync(cluster));
        cluster.Condition("ReleaseReady")["status"] = "True";
        Assert.Equal("rolling-out none", await ReleaseAsync(cluster));
    }

    // The conditions of the last release are still on it.
    [Theory]
    [InlineData("aws-released")]
    [InlineData("azure-released")]
    [InlineData("gcp-released")]
    public async Task A_claim_that_is_being_deleted_is_not_released(string recording)
    {
        using var cluster = new FakeCluster(recording);
        Assert.Equal("released ready", await ReleaseAsync(cluster));
        cluster.Service["metadata"]!["deletionTimestamp"] = "2026-12-24T11:59:00Z";
        var s = await cluster.StatusAsync();
        Assert.Equal(("unknown", "none", "Deleting"), (At(s, "release", "state"), At(s, "release", "confirmation"), At(s, "release", "reason")));
        Assert.Equal(("progressing", "progressing"), (Signal(s, "infrastructure"), Signal(s, "health")));
        if (recording == "gcp-released")
        {
            Assert.Equal("progressing", Signal(s, "database"));
        }
    }

    // scripts/check.sh validates these answers against the schema.
    [Theory]
    [InlineData(null)]
    [InlineData("oracle")]
    public async Task A_claim_without_a_known_cloud_leaves_the_list_valid(string? label)
    {
        using var cluster = new FakeCluster("gcp-released");
        cluster.Service["spec"]!["crossplane"]!["compositionSelector"]!["matchLabels"] =
            label is null ? new JsonObject() : new JsonObject { ["platform.jordandesigns.io/cloud"] = label };
        var (_, body) = await cluster.GetAsync("/v1/teams/team-data/services", Ask.Token("team-data"));
        var s = Assert.Single(JsonNode.Parse(body)!["items"]!.AsArray())!;
        Assert.Equal(("unknown", "unknown", "CloudUnknown", "unknown"), (At(s, "cloud"), At(s, "release", "state"), At(s, "release", "reason"), Signal(s, "health")));
        Assert.Equal("ok", Signal(s, "gitops"));
    }

    [Theory]
    [InlineData("claims/team-data", true)]
    [InlineData("claims/team-demo", false)]
    [InlineData("claims/team-data/../team-demo", false)]
    [InlineData(null, false)]
    public async Task The_claims_link_is_only_for_the_teams_own_folder(string? path, bool linked)
    {
        using var cluster = new FakeCluster("gcp-released");
        cluster.Application["spec"]!["source"]!["path"] = path;
        Assert.Equal(linked, (await cluster.StatusAsync())["links"]!.AsObject().ContainsKey("claims"));
    }

    [Fact]
    public async Task Task_definitions_that_cannot_be_read_leave_release_and_health_unknown()
    {
        using var cluster = new FakeCluster("aws-released");
        cluster.Refuse("/taskdefinitions");
        var s = await cluster.StatusAsync();
        Assert.Equal(("unknown", "unknown"), (At(s, "release", "state"), Signal(s, "health")));
    }

    [Theory]
    [InlineData("crossplane")]
    [InlineData("provider-gcp-cloudrun")]
    public async Task A_stopped_controller_makes_its_signals_unknown(string deployment)
    {
        using var cluster = new FakeCluster("gcp-released");
        cluster.Stop(deployment);
        var s = await cluster.StatusAsync();
        Assert.Equal(("unknown", "none"), (At(s, "release", "state"), At(s, "release", "confirmation")));
        Assert.All(["infrastructure", "health", "database"], n => Assert.Equal("unknown", Signal(s, n)));
        Assert.Equal("ok", Signal(s, "gitops"));
    }

    [Theory]
    [InlineData("/deployments")]
    [InlineData("/v2services/")]
    [InlineData("/applications/")]
    public async Task What_cannot_be_read_is_unknown(string refused)
    {
        using var cluster = new FakeCluster("gcp-released");
        cluster.Refuse(refused);
        var s = await cluster.StatusAsync();
        var gitops = refused == "/applications/";
        Assert.Equal(gitops ? "unknown" : "ok", Signal(s, "gitops"));
        Assert.Equal(gitops ? "ok" : "unknown", Signal(s, "health"));
        Assert.Equal(gitops ? "released" : "unknown", At(s, "release", "state"));
    }

    [Fact]
    public async Task A_claim_that_cannot_be_read_is_503_and_not_an_empty_list()
    {
        using var cluster = new FakeCluster("gcp-released");
        cluster.Refuse("/webservices");
        Assert.Equal(HttpStatusCode.ServiceUnavailable, (await cluster.GetAsync("/v1/teams/team-data/services", Ask.Token("team-data"))).Status);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, (await cluster.GetAsync("/v1/teams/team-data/services/web-a", Ask.Token("team-data"))).Status);
    }

    [Theory]
    [InlineData(299, "ok")]
    [InlineData(301, "stale")]
    public async Task Gitops_older_than_five_minutes_is_stale(int seconds, string expected)
    {
        using var cluster = new FakeCluster("gcp-released");
        cluster.Application["status"]!["reconciledAt"] = FakeCluster.Now.AddSeconds(-seconds).ToString("O");
        var s = await cluster.StatusAsync();
        Assert.Equal(expected, Signal(s, "gitops"));
        Assert.Equal("released", At(s, "release", "state"));
    }

    // observedAt is a source's own time of looking, and never this API's.
    [Theory]
    [InlineData("gcp-released", "null")]
    [InlineData("azure-released", "2026-12-24T11:59:00")]
    public async Task ObservedAt_is_the_sources_own_time_or_null(string recording, string health)
    {
        using var cluster = new FakeCluster(recording);
        var s = await cluster.StatusAsync();
        Assert.Equal("null", At(s, "signals", "infrastructure", "observedAt"));
        Assert.StartsWith(health, At(s, "signals", "health", "observedAt"), StringComparison.Ordinal);
        Assert.StartsWith("2026-12-24T11:58:00", At(s, "signals", "gitops", "observedAt"), StringComparison.Ordinal);
    }

    [Fact]
    public async Task A_service_nothing_has_reported_on_is_still_a_valid_answer()
    {
        using var cluster = new FakeCluster("aws-released");
        cluster.Service.AsObject().Remove("status");
        cluster.Service["spec"]!["crossplane"]!.AsObject().Remove("resourceRefs");
        var s = await cluster.StatusAsync();
        Assert.Equal("rolling-out", At(s, "release", "state"));
        Assert.Equal("null", At(s, "url"));
        Assert.Equal(("progressing", "progressing"), (Signal(s, "infrastructure"), Signal(s, "health")));
    }

    [Fact]
    public async Task The_list_holds_the_same_status_as_the_item()
    {
        using var cluster = new FakeCluster("aws-failed");
        var (status, body) = await cluster.GetAsync("/v1/teams/team-demo/services", Ask.Token("team-demo"));
        Assert.Equal(HttpStatusCode.OK, status);
        var item = Assert.Single(JsonNode.Parse(body)!["items"]!.AsArray());
        Assert.True(JsonNode.DeepEquals(item, await cluster.StatusAsync()));
    }
}
