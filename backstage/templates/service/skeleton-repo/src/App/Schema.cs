using Npgsql;

namespace App;

// Readiness waits on this: the service takes traffic only after its
// migrations are in. Liveness does not, so a database outage makes the
// service unready without the runtime restarting it in a loop.
internal sealed class SchemaState
{
    private volatile string? failure = "migrations have not run yet";

    public bool Ready => failure is null;

    public string? Failure => failure;

    public void Succeeded() => failure = null;

    public void Failed(string reason) => failure = reason;

    // What a caller of /healthz/ready may see. A PostgresException's SQLSTATE
    // and message name the failing statement, never the connection, so no
    // host or password can leak through the endpoint.
    public static string Describe(Exception e) => e switch
    {
        PostgresException p => $"{p.SqlState} {p.MessageText}",
        NpgsqlException => "cannot reach the database",
        _ => e.GetType().Name,
    };
}

// Applies migrations at startup and retries with backoff, because the
// database can come up after the service (first create, a failover). A
// migration that fails the same way every time keeps the service unready
// and says why in /healthz/ready and the log, which is what the release gate
// and the runtime's health check see.
internal sealed class MigrationService(Migrator migrator, SchemaState state, ILogger<MigrationService> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var delay = TimeSpan.FromSeconds(1);
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await migrator.ApplyAsync(stoppingToken);
                state.Succeeded();
                return;
            }
            catch (Exception e) when (e is not OperationCanceledException)
            {
                var reason = SchemaState.Describe(e);
                state.Failed($"migration failed: {reason}");
                Log.MigrationFailed(logger, reason, delay);
            }

            await Task.Delay(delay, stoppingToken);
            delay = TimeSpan.FromSeconds(Math.Min(delay.TotalSeconds * 2, 30));
        }
    }
}

internal static class Fatal
{
    // The platform's own configuration messages name the missing setting and
    // nothing else; anything else is described as readiness describes it.
    public static string Describe(Exception e) =>
        e is InvalidOperationException && e.Source == typeof(Fatal).Assembly.GetName().Name
            ? e.Message
            : SchemaState.Describe(e);
}
