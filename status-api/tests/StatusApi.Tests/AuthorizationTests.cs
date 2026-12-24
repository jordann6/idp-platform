using System.Net;

namespace StatusApi.Tests;

public sealed class AuthorizationTests
{
    private const string Own = "/v1/teams/team-demo/services";

    [Theory]
    [InlineData("none")]
    [InlineData("blank")]
    [InlineData("not a token")]
    [InlineData("bad signature")]
    [InlineData("expired")]
    [InlineData("other audience")]
    [InlineData("too long")]
    public async Task No_valid_token_is_401_and_reads_nothing(string kind)
    {
        var caller = "system:serviceaccount:team-demo:status-caller";
        var token = kind switch
        {
            "none" => null,
            "blank" => "  ",
            "not a token" => "a.b!.c",
            "bad signature" => Ask.TokenFor(caller, signature: "bad"),
            "expired" => Ask.TokenFor(caller, minutesLeft: -1),
            "other audience" => Ask.TokenFor(caller, "https://kubernetes.default.svc"),
            _ => Ask.TokenFor(caller, signature: new string('a', 9000)),
        };
        using var cluster = new FakeCluster("aws-released");
        Assert.Equal(HttpStatusCode.Unauthorized, (await cluster.GetAsync(Own, token)).Status);
        Assert.Equal(HttpStatusCode.Unauthorized, (await cluster.GetAsync(Own + "/web-a", token)).Status);
        Assert.Empty(cluster.Reads);
        // Only a forged signature is worth asking the API server about.
        Assert.Equal(kind == "bad signature" ? 2 : 0, cluster.Calls.Count);
    }

    // Each of these parses, and fails only when a field is read.
    [Theory]
    [InlineData("""{"aud":["AUD"],"aud":[],"exp":EXP,"sub":"a"}""")]
    [InlineData("""{"aud":["AUD"],"exp":EXP,"sub":"a","sub":"b"}""")]
    [InlineData("""{"aud":["AUD"],"exp":EXP,"sub":"\ud800"}""")]
    [InlineData("""{"aud":["\ud800"],"exp":EXP,"sub":"a"}""")]
    [InlineData("""{"aud":["AUD"],"exp":1e400,"sub":"a"}""")]
    [InlineData("""{"aud":"AUD","exp":EXP,"sub":"a"}""")]
    [InlineData("""{"aud":["AUD"],"exp":EXP,"sub":7}""")]
    [InlineData("[]")]
    [InlineData("null")]
    [InlineData("{")]
    public async Task A_malformed_token_is_401_in_the_contracts_shape(string claims)
    {
        using var cluster = new FakeCluster("aws-released");
        claims = claims.Replace("AUD", Caller.Audience, StringComparison.Ordinal)
            .Replace("EXP", FakeCluster.Now.AddMinutes(9).ToUnixTimeSeconds().ToString(System.Globalization.CultureInfo.InvariantCulture), StringComparison.Ordinal);
        var token = $"e30.{System.Buffers.Text.Base64Url.EncodeToString(System.Text.Encoding.UTF8.GetBytes(claims))}.good";
        Assert.Equal((HttpStatusCode.Unauthorized, """{"error":"a valid team token is required"}"""), await cluster.GetAsync(Own, token));
        Assert.Empty(cluster.Calls);
    }

    [Theory]
    [InlineData("/v1/teams/team-data/services")]
    [InlineData("/v1/teams/team-data/services/web-a")]
    [InlineData("/v1/teams/team-absent/services")]
    [InlineData("/v1/teams/TEAM-DEMO/services")]
    [InlineData("/v1/teams/argocd/services")]
    [InlineData("/v1/teams/team-demo%2F..%2Fteam-data/services")]
    public async Task Another_teams_path_is_403_before_any_read(string path)
    {
        using var cluster = new FakeCluster("aws-released");
        var (status, body) = await cluster.GetAsync(path, Ask.Token("team-demo"));
        Assert.Equal(HttpStatusCode.Forbidden, status);
        Assert.Equal("""{"error":"this token does not belong to that team"}""", body);
        Assert.Empty(cluster.Reads);
    }

    [Theory]
    [InlineData("system:serviceaccount:team-demo:default")]
    [InlineData("system:serviceaccount:team-demo:status-reader")]
    [InlineData("system:serviceaccount:kube-system:status-caller")]
    [InlineData("system:serviceaccount:team-demo:status-caller:x")]
    [InlineData("system:serviceaccount:team-demo:status-caller\\n")]
    [InlineData("jordan")]
    public async Task A_valid_token_that_is_not_the_teams_caller_is_403(string user)
    {
        using var cluster = new FakeCluster("aws-released");
        Assert.Equal(HttpStatusCode.Forbidden, (await cluster.GetAsync(Own, Ask.TokenFor(user))).Status);
        Assert.Empty(cluster.Reads);
    }

    [Theory]
    [InlineData("X-Team")]
    [InlineData("X-Forwarded-User")]
    [InlineData("X-Remote-User")]
    [InlineData("Impersonate-User")]
    [InlineData("X-Original-URL")]
    public async Task Headers_and_queries_naming_a_team_change_nothing(string header)
    {
        using var cluster = new FakeCluster("aws-released");
        var other = Ask.Token("team-data");
        void Spoof(HttpRequestMessage r)
        {
            r.Headers.Add(header, header == "X-Team" ? "team-demo" : Ask.Token("team-demo"));
        }

        Assert.Equal(HttpStatusCode.Forbidden, (await cluster.GetAsync(Own + "?team=team-data&namespace=team-data", other, Spoof)).Status);
        Assert.Equal(HttpStatusCode.Unauthorized, (await cluster.GetAsync(Own + "?access_token=" + Ask.Token("team-demo"), null, Spoof)).Status);
        Assert.Empty(cluster.Reads);

        var (status, _) = await cluster.GetAsync(Own + "?team=team-data", Ask.Token("team-demo"), r => r.Headers.Add(header, "team-data"));
        Assert.Equal(HttpStatusCode.OK, status);
        Assert.All(cluster.Reads.Where(r => r.As is not null), r => Assert.Equal("system:serviceaccount:team-demo:status-reader", r.As));
        Assert.DoesNotContain(cluster.Reads, r => r.Path.Contains("team-data", StringComparison.Ordinal));
    }

    // A caller account outside the team namespaces has no team, not even on a
    // path that names its own namespace.
    [Theory]
    [InlineData("kube-system")]
    [InlineData("crossplane-system")]
    public async Task A_caller_account_outside_the_team_namespaces_is_403(string ns)
    {
        using var cluster = new FakeCluster("aws-released");
        Assert.Equal(HttpStatusCode.Forbidden, (await cluster.GetAsync($"/v1/teams/{ns}/services", Ask.Token(ns))).Status);
        Assert.Empty(cluster.Reads);
    }

    [Fact]
    public async Task No_answer_may_be_cached()
    {
        using var cluster = new FakeCluster("aws-released");
        await using var app = cluster.App();
        using var client = app.CreateClient();
        foreach (var token in new[] { "x", Ask.Token("team-demo") })
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, Own);
            request.Headers.Add("Authorization", $"Bearer {token}");
            using var response = await client.SendAsync(request, TestContext.Current.CancellationToken);
            Assert.True(response.Headers.CacheControl?.NoStore);
        }
    }

    [Fact]
    public async Task Two_authorization_headers_are_401()
    {
        using var cluster = new FakeCluster("aws-released");
        var (status, _) = await cluster.GetAsync(Own, Ask.Token("team-demo"),
            r => r.Headers.TryAddWithoutValidation("Authorization", $"Bearer {Ask.Token("team-data")}"));
        Assert.Equal(HttpStatusCode.Unauthorized, status);
        Assert.Empty(cluster.Reads);
    }

    [Fact]
    public async Task A_token_for_another_audience_is_401()
    {
        using var cluster = new FakeCluster("aws-released") { ReviewedAudience = "https://kubernetes.default.svc" };
        Assert.Equal(HttpStatusCode.Unauthorized, (await cluster.GetAsync(Own, Ask.Token("team-demo"))).Status);
        Assert.Empty(cluster.Reads);
    }

    // The API server names the audience beside authenticated false too.
    [Fact]
    public async Task A_token_the_review_does_not_authenticate_is_401()
    {
        using var cluster = new FakeCluster("aws-released") { ReviewSaysAuthenticated = false };
        Assert.Equal(HttpStatusCode.Unauthorized, (await cluster.GetAsync(Own, Ask.Token("team-demo"))).Status);
        Assert.Empty(cluster.Reads);
    }

    [Fact]
    public async Task A_review_that_cannot_run_is_503_and_reads_nothing()
    {
        using var cluster = new FakeCluster("aws-released") { TokenReviewFails = true };
        Assert.Equal(HttpStatusCode.ServiceUnavailable, (await cluster.GetAsync(Own, Ask.Token("team-demo"))).Status);
        Assert.Empty(cluster.Reads);
    }

    [Theory]
    [InlineData("no-such-service")]
    [InlineData("..%2F..%2Fsecrets%2Fx")]
    [InlineData("web-a%3Fwatch=1")]
    public async Task An_unknown_name_in_the_own_team_is_404(string name)
    {
        using var cluster = new FakeCluster("aws-released");
        Assert.Equal(HttpStatusCode.NotFound, (await cluster.GetAsync($"{Own}/{name}", Ask.Token("team-demo"))).Status);
        Assert.DoesNotContain(cluster.Reads, r => r.Path.Contains("secrets", StringComparison.Ordinal));
    }

    [Fact]
    public async Task Health_needs_no_token_and_reads_nothing()
    {
        using var cluster = new FakeCluster("aws-released");
        Assert.Equal((HttpStatusCode.OK, """{"status":"ok"}"""), await cluster.GetAsync("/healthz"));
        Assert.Empty(cluster.Calls);
    }
}
