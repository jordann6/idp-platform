using System.Net;

namespace App.Tests;

public sealed class HealthTests(TestDatabase db) : IClassFixture<TestDatabase>
{
    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    [Fact]
    public async Task Is_live_and_then_ready_once_migrated()
    {
        await using var app = db.App();
        using var client = app.CreateClient();

        using var live = await client.GetAsync(new Uri("/healthz/live", UriKind.Relative), Ct);
        Assert.Equal(HttpStatusCode.OK, live.StatusCode);

        await Ready.WaitAsync(client, Ct);
    }

    // The release gate depends on this: no database means unready, never a
    // crash loop, and the reason never carries the host or the password.
    [Fact]
    public async Task Is_unready_without_its_database_and_leaks_nothing()
    {
        const string password = "pw-that-must-not-appear";
        var settings = db.Settings;
        settings["DB_HOST"] = "127.0.0.1";
        settings["DB_PORT"] = "1";
        settings["DB_PASSWORD"] = password;
        await using var app = db.App(settings);
        using var client = app.CreateClient();

        using var live = await client.GetAsync(new Uri("/healthz/live", UriKind.Relative), Ct);
        Assert.Equal(HttpStatusCode.OK, live.StatusCode);

        using var ready = await client.GetAsync(new Uri("/healthz/ready", UriKind.Relative), Ct);
        var body = await ready.Content.ReadAsStringAsync(Ct);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, ready.StatusCode);
        Assert.Contains("unready", body, StringComparison.Ordinal);
        Assert.DoesNotContain(password, body, StringComparison.Ordinal);
        Assert.DoesNotContain("127.0.0.1", body, StringComparison.Ordinal);
    }
}
