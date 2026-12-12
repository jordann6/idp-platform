using Npgsql;

namespace App;

internal static class Health
{
    public const string LivePath = "/healthz/live";
    public const string ReadyPath = "/healthz/ready";

    // Liveness says only that the process serves HTTP. Readiness says it can
    // do its job: migrations applied and the database answering now. The
    // WebService healthPath points at readiness, so the load balancer and the
    // release gate never count a service that cannot reach its data.
    public static void Map(WebApplication app)
    {
        app.MapGet(LivePath, () => Results.Ok(new { status = "live", release = Release.Version }));

        app.MapGet(ReadyPath, async (SchemaState schema, NpgsqlDataSource db, CancellationToken ct) =>
        {
            if (!schema.Ready)
            {
                return Unready(schema.Failure!);
            }

            try
            {
                await using var cmd = db.CreateCommand("SELECT 1");
                await cmd.ExecuteScalarAsync(ct);
                return Results.Ok(new { status = "ready", release = Release.Version });
            }
            catch (Exception e) when (e is NpgsqlException or TimeoutException)
            {
                return Unready(SchemaState.Describe(e));
            }
        });
    }

    private static IResult Unready(string reason) =>
        Results.Json(new { status = "unready", reason, release = Release.Version }, statusCode: StatusCodes.Status503ServiceUnavailable);

    // The image's HEALTHCHECK: the runtime image has no shell or curl, so the
    // app checks itself. Exit 0 when liveness answers 200.
    public static async Task<int> ProbeAsync(string port)
    {
        using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(3) };
        try
        {
            using var response = await http.GetAsync(new Uri($"http://127.0.0.1:{port}{LivePath}"));
            return response.IsSuccessStatusCode ? 0 : 1;
        }
        catch (HttpRequestException)
        {
            return 1;
        }
        catch (TaskCanceledException)
        {
            return 1;
        }
    }
}
