using System.Net;

namespace StatusApi.Tests;

public sealed class FloodTests
{
    // The caller's token was never seen, so it has no lane of its own yet.
    [Theory]
    [InlineData("another name each time")]
    [InlineData("the caller's own name")]
    public async Task A_new_caller_is_answered_during_a_flood_of_forged_tokens(string kind)
    {
        using var cluster = new FakeCluster("aws-released") { HoldReviews = new() };
        await using var app = cluster.App();
        using var client = app.CreateClient();
        async Task<HttpStatusCode> SendAsync(string token)
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, "/v1/teams/team-demo/services");
            request.Headers.Add("Authorization", "Bearer " + token);
            using var response = await client.SendAsync(request, TestContext.Current.CancellationToken);
            return response.StatusCode;
        }

        var forged = Enumerable.Range(0, 100).Select(i => SendAsync(kind == "the caller's own name"
            ? Ask.TokenFor("system:serviceaccount:team-demo:status-caller", signature: $"bad{i}")
            : Ask.TokenFor($"{i}-{new string('x', 5000)}", signature: "bad"))).ToList();
        while (cluster.Calls.Count < (kind == "the caller's own name" ? 2 : 8))
        {
            await Task.Delay(10, TestContext.Current.CancellationToken);
        }

        await Task.Delay(300, TestContext.Current.CancellationToken);
        var real = SendAsync(Ask.Token("team-demo"));
        await Task.Delay(100, TestContext.Current.CancellationToken);
        // Never more than eight at once, however many are waiting.
        Assert.InRange(cluster.Calls.Count, 2, 8);
        cluster.HoldReviews.SetResult();
        Assert.Equal(HttpStatusCode.OK, await real);
        Assert.All(await Task.WhenAll(forged), s => Assert.Equal(HttpStatusCode.Unauthorized, s));
    }
}
