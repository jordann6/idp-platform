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

    // state, confirmation, infrastructure, health
    [Theory]
    [InlineData("aws-released", "released", "ready", "ok", "ok")]
    [InlineData("gcp-released", "released", "ready", "ok", "ok")]
    [InlineData("azure-accepted", "rolling-out", "accepted", "ok", "unknown")]
    [InlineData("aws-rolling", "rolling-out", "none", "progressing", "ok")]
    [InlineData("gcp-rolling", "rolling-out", "none", "progressing", "ok")]
    [InlineData("azure-released", "released", "ready", "ok", "ok")]
    [InlineData("azure-pending", "rolling-out", "accepted", "progressing", "ok")]
    [InlineData("azure-behind", "rolling-out", "accepted", "progressing", "ok")]
    [InlineData("azure-never-ready", "failed", "none", "progressing", "ok")]
    [InlineData("azure-stale", "unknown", "none", "progressing", "stale")]
    [InlineData("azure-missing", "unknown", "none", "progressing", "unknown")]
    [InlineData("azure-rolling", "rolling-out", "none", "progressing", "unknown")]
    [InlineData("aws-failed", "failed", "none", "progressing", "ok")]
    [InlineData("gcp-failed", "failed", "none", "progressing", "ok")]
    [InlineData("azure-failed", "failed", "none", "progressing", "unknown")]
    public async Task Each_recorded_release_keeps_its_signals_apart(string recording, string state, string confirmation, string infrastructure, string health)
    {
        using var cluster = new FakeCluster(recording);
        var s = await cluster.StatusAsync();
        Assert.Equal((state, confirmation), (At(s, "release", "state"), At(s, "release", "confirmation")));
        Assert.Equal((infrastructure, health), (At(s, "signals", "infrastructure", "state"), At(s, "signals", "health", "state")));
        Assert.Equal("ok", At(s, "signals", "gitops", "state"));
        Assert.Equal(recording.Split('-')[0], At(s, "cloud"));
        Assert.Equal(recording.StartsWith("gcp", StringComparison.Ordinal), s["signals"]!.AsObject().ContainsKey("database"));
    }

    [Fact]
    public async Task Aws_reports_the_digest_of_the_task_definition_that_runs()
    {
        using var released = new FakeCluster("aws-released");
        var s = await released.StatusAsync();
        Assert.Equal(At(s, "release", "requestedDigest"), At(s, "release", "runningDigest"));
        Assert.Equal("idp-team-demo-web-a:2", At(s, "release", "runningRevision"));

        using var failed = new FakeCluster("aws-failed");
        var f = await failed.StatusAsync();
        Assert.StartsWith("sha256:", At(f, "release", "runningDigest"), StringComparison.Ordinal);
        Assert.NotEqual(At(f, "release", "requestedDigest"), At(f, "release", "runningDigest"));
        Assert.Equal("idp-team-demo-web-a:1", At(f, "release", "runningRevision"));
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
        var s = await cluster.StatusAsync();
        Assert.Equal("rolling-out", At(s, "release", "state"));
        Assert.NotEqual("ready", At(s, "release", "confirmation"));
    }

    [Fact]
    public async Task Azure_Released_counts_only_with_a_current_reading_of_that_release()
    {
        async Task<(string, string)> Release(FakeCluster c)
        {
            var s = await c.StatusAsync();
            return (At(s, "release", "state"), At(s, "release", "confirmation"));
        }

        // The old Composition's Released, once a checker exists but has not
        // reported, then with a checker nobody may read.
        using var old = new FakeCluster("azure-accepted");
        Assert.Equal(("rolling-out", "accepted"), await Release(old));
        old.AddEmptyAzureState();
        Assert.Equal(("unknown", "none"), await Release(old));

        using var cluster = new FakeCluster("azure-released");
        Assert.Equal(("released", "ready"), await Release(cluster));
        cluster.ReadAzureAt(TimeSpan.FromSeconds(301));
        Assert.Equal(("unknown", "none"), await Release(cluster));
        cluster.ReadAzureAt(TimeSpan.FromSeconds(10));
        var entry = cluster.AzureState!["apps"]!["idp-team-ops-web-a"]!;
        entry["release"] = "aaaaaaaaaaaa";
        Assert.Equal(("rolling-out", "accepted"), await Release(cluster));
        entry["release"] = "ea815373f321";
        entry["latestRevision"] = "idp-team-ops-web-a--0000003";
        Assert.Equal(("rolling-out", "accepted"), await Release(cluster));
        cluster.Refuse("azure-release-state");
        Assert.Equal(("unknown", "none"), await Release(cluster));
    }

    [Fact]
    public async Task A_first_aws_release_that_nobody_waited_for_is_accepted_only()
    {
        using var cluster = new FakeCluster("aws-released");
        cluster.Runtime["spec"]!["forProvider"]!["waitForSteadyState"] = false;
        var s = await cluster.StatusAsync();
        Assert.Equal(("rolling-out", "accepted"), (At(s, "release", "state"), At(s, "release", "confirmation")));
        Assert.Equal("progressing", At(s, "signals", "health", "state"));
    }

    [Fact]
    public async Task A_condition_for_an_older_generation_is_not_believed()
    {
        using var cluster = new FakeCluster("gcp-released");
        cluster.Service["metadata"]!["generation"] = 4;
        foreach (var c in cluster.Service["status"]!["conditions"]!.AsArray())
        {
            c!["observedGeneration"] = 3;
        }

        var s = await cluster.StatusAsync();
        Assert.Equal("rolling-out", At(s, "release", "state"));
        Assert.Equal("progressing", At(s, "signals", "infrastructure", "state"));
    }

    [Theory]
    [InlineData("crossplane")]
    [InlineData("provider-aws-ecs")]
    public async Task A_stopped_controller_makes_its_signals_unknown(string deployment)
    {
        using var cluster = new FakeCluster("aws-released");
        cluster.Stop(deployment);
        var s = await cluster.StatusAsync();
        Assert.Equal(("unknown", "none"), (At(s, "release", "state"), At(s, "release", "confirmation")));
        Assert.Equal("unknown", At(s, "signals", "infrastructure", "state"));
        Assert.Equal("unknown", At(s, "signals", "health", "state"));
        Assert.Equal("ok", At(s, "signals", "gitops", "state"));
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
        Assert.Equal(gitops ? "unknown" : "ok", At(s, "signals", "gitops", "state"));
        Assert.Equal(gitops ? "ok" : "unknown", At(s, "signals", "health", "state"));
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
        using var cluster = new FakeCluster("aws-released");
        cluster.Application["status"]!["reconciledAt"] = FakeCluster.Now.AddSeconds(-seconds).ToString("O");
        var s = await cluster.StatusAsync();
        Assert.Equal(expected, At(s, "signals", "gitops", "state"));
        Assert.Equal("released", At(s, "release", "state"));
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
        Assert.Equal("progressing", At(s, "signals", "infrastructure", "state"));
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
