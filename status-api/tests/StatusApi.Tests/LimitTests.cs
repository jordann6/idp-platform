using System.Net;
using System.Text.Json.Nodes;

namespace StatusApi.Tests;

public sealed class LimitTests
{
    private const string Own = "/v1/teams/team-demo/services";

    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private static HttpRequestMessage Get(string team, string signature = "good")
    {
        var request = new HttpRequestMessage(HttpMethod.Get, $"/v1/teams/{team}/services");
        request.Headers.Add("Authorization", "Bearer " + Ask.TokenFor($"system:serviceaccount:{team}:status-caller", signature: signature));
        return request;
    }

    [Fact]
    public async Task A_full_review_gate_is_429_before_the_token_review()
    {
        using var cluster = new FakeCluster("aws-released") { Limits = new() { Reviews = Limits.Create<int>(1, 0, 1, 0) } };
        using var held = await cluster.Limits.Reviews.AcquireAsync(0, 1, Ct);
        var (status, body) = await cluster.GetAsync(Own, Ask.Token("team-demo"));
        Assert.Equal((HttpStatusCode.TooManyRequests, """{"error":"too many requests, try again shortly"}"""), (status, body));
        Assert.Empty(cluster.Calls);
    }

    // What a stranger sends picks one of a fixed number of lanes, and is not
    // kept as a key of its own.
    [Fact]
    public void Tokens_share_a_fixed_number_of_lanes() =>
        Assert.Equal(Enumerable.Range(0, Limits.Lanes), Enumerable.Range(0, 5000).Select(i => Limits.Lane($"token-{i}")).Distinct().Order());

    [Fact]
    public async Task A_flood_of_one_token_leaves_the_other_lanes_their_reviews()
    {
        using var limits = new Limits();
        var flood = Enumerable.Range(0, 100).Select(_ => limits.ReviewAsync("a", "x", FakeCluster.Now, Ct).AsTask()).ToList();
        Assert.Equal(2, flood.Count(f => f.IsCompleted));
        using var other = await limits.ReviewAsync("b", "x", FakeCluster.Now, Ct);
        Assert.True(other.IsAcquired);
        await DrainAsync(flood);
    }

    // Every connection but one is ahead in the same lane.
    [Fact]
    public async Task A_caller_in_a_flooded_lane_waits_and_is_not_refused()
    {
        using var limits = new Limits();
        var shared = Enumerable.Range(0, 5000).Select(i => $"token-{i}").First(t => Limits.Lane(t) == Limits.Lane("real"));
        var flood = Enumerable.Range(1, Limits.MaxConnections - 1).Select(_ => limits.ReviewAsync(shared, "x", FakeCluster.Now, Ct).AsTask()).ToList();
        var real = limits.ReviewAsync("real", "x", FakeCluster.Now, Ct).AsTask();
        Assert.False(real.IsCompleted);
        await DrainAsync(flood);
        using var lease = await real;
        Assert.True(lease.IsAcquired);
    }

    private static async Task DrainAsync(List<Task<System.Threading.RateLimiting.RateLimitLease>> flood)
    {
        foreach (var request in flood)
        {
            using var lease = await request;
            Assert.True(lease.IsAcquired);
        }
    }

    // A token is remembered for 5 minutes and then waits with the others.
    [Theory]
    [InlineData(299, true)]
    [InlineData(301, false)]
    public async Task A_verified_token_loses_its_lane_after_five_minutes(int seconds, bool own)
    {
        using var limits = new Limits { Reviews = Limits.Create<int>(1, 0, 1, 0) };
        using var held = await limits.Reviews.AcquireAsync(0, 1, Ct);
        limits.Passed("real", FakeCluster.Now);
        using var lease = await limits.ReviewAsync("real", "x", FakeCluster.Now.AddSeconds(seconds), Ct);
        Assert.Equal(own, lease.IsAcquired);
    }

    [Fact]
    public async Task A_flood_of_forged_tokens_for_the_same_account_leaves_a_verified_token_its_lane()
    {
        using var cluster = new FakeCluster("aws-released") { Limits = new() { Reviews = Limits.Create<int>(1, 0, 1, 0) } };
        var token = Ask.Token("team-demo");
        Assert.Equal(HttpStatusCode.OK, (await cluster.GetAsync(Own, token)).Status);
        using var held = await cluster.Limits.Reviews.AcquireAsync(0, 1, Ct);
        Assert.Equal(HttpStatusCode.OK, (await cluster.GetAsync(Own, token)).Status);
        var forged = Ask.TokenFor("system:serviceaccount:team-demo:status-caller", signature: "bad");
        Assert.Equal(HttpStatusCode.TooManyRequests, (await cluster.GetAsync(Own, forged)).Status);
        // The lane is not a login. A token that stopped being valid is refused.
        cluster.ReviewedAudience = "https://kubernetes.default.svc";
        Assert.Equal(HttpStatusCode.Unauthorized, (await cluster.GetAsync(Own, token)).Status);
    }

    [Fact]
    public async Task A_team_that_floods_its_own_reads_gets_429_and_not_more_memory()
    {
        using var cluster = new FakeCluster("aws-released") { Hold = new() };
        await using var app = cluster.App();
        using var client = app.CreateClient();
        var requests = Enumerable.Range(0, 40).Select(async _ =>
        {
            using var request = Get("team-demo");
            using var response = await client.SendAsync(request, Ct);
            return response.StatusCode;
        }).ToList();
        // The ones that are refused come back while the reads are still held.
        while (requests.Count(r => r.IsCompleted) < 32)
        {
            await Task.Delay(10, Ct);
        }

        Assert.InRange(cluster.Reads.Count(), 1, 2);
        cluster.Hold.SetResult();
        var answers = await Task.WhenAll(requests);
        Assert.Equal(8, answers.Count(a => a == HttpStatusCode.OK));
        Assert.Equal(32, answers.Count(a => a == HttpStatusCode.TooManyRequests));
    }

    [Fact]
    public async Task A_request_past_its_deadline_is_503()
    {
        using var cluster = new FakeCluster("aws-released") { Hold = new(), Limits = new() { Deadline = TimeSpan.FromMilliseconds(200) } };
        var (status, body) = await cluster.GetAsync(Own, Ask.Token("team-demo"));
        Assert.Equal((HttpStatusCode.ServiceUnavailable, """{"error":"the answer took too long"}"""), (status, body));
    }

    [Theory]
    [InlineData(0, 0, false)]
    [InlineData(23, 23, false)]
    [InlineData(50, 50, false)]
    [InlineData(51, 50, true)]
    public async Task A_list_is_paged_and_says_when_it_is_cut(int services, int listed, bool truncated)
    {
        using var cluster = new FakeCluster("gcp-released");
        cluster.Grow(services);
        var (status, body) = await cluster.GetAsync("/v1/teams/team-data/services", Ask.Token("team-data"));
        Assert.Equal(HttpStatusCode.OK, status);
        var answer = JsonNode.Parse(body)!;
        Assert.Equal(listed, answer["items"]!.AsArray().Select(i => i!["name"]!.GetValue<string>()).Distinct().Count());
        Assert.Equal(truncated, answer["truncated"]!.GetValue<bool>());
    }
}
