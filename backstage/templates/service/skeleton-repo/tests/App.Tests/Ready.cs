using System.Net;

namespace App.Tests;

internal static class Ready
{
    // Migrations run in the background at startup, so wait for readiness the
    // way the release gate and the load balancer do.
    public static async Task WaitAsync(HttpClient client, CancellationToken ct)
    {
        var deadline = DateTime.UtcNow.AddSeconds(30);
        while (true)
        {
            using var response = await client.GetAsync(new Uri("/healthz/ready", UriKind.Relative), ct);
            if (response.StatusCode == HttpStatusCode.OK)
            {
                return;
            }

            if (DateTime.UtcNow > deadline)
            {
                throw new TimeoutException($"not ready after 30s: {await response.Content.ReadAsStringAsync(ct)}");
            }

            await Task.Delay(200, ct);
        }
    }
}
