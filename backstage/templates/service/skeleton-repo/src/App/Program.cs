using App;
using Npgsql;

// Reference app for the idp-platform golden path (ADR-0029): an HTTP API that
// writes and reads PostgreSQL rows, with separate liveness and readiness.
//
//   App                 serve on PORT (8080), migrating at startup
//   App migrate         apply migrations and exit (the CI migration step)
//   App healthcheck     probe liveness on localhost (the image HEALTHCHECK)
var port = Environment.GetEnvironmentVariable("PORT") is { Length: > 0 } p ? p : "8080";

// The app is PID 1 in its container, where an unhandled exception's abort()
// is ignored and the process hangs instead of exiting. Every failure ends
// here instead: a one-line reason, and exit 1, so a failed migrate step or a
// missing binding fails fast and visibly.
try
{
    if (args is ["healthcheck"])
    {
        return await Health.ProbeAsync(port);
    }

    if (args is ["migrate"])
    {
        var config = new ConfigurationBuilder().AddEnvironmentVariables().Build();
        await using var dataSource = Database.Create(config);
        using var loggers = LoggerFactory.Create(b => b.AddSimpleConsole(o => o.SingleLine = true));
        var ran = await new Migrator(dataSource, loggers.CreateLogger<Migrator>()).ApplyAsync(CancellationToken.None);
        Console.WriteLine(ran.Count == 0 ? "schema is current" : $"applied {string.Join(", ", ran)}");
        return 0;
    }

    var builder = WebApplication.CreateBuilder(args);
    builder.WebHost.UseUrls($"http://0.0.0.0:{port}");
    builder.Logging.AddSimpleConsole(o => o.SingleLine = true);
    builder.Services.AddSingleton(sp => Database.Create(sp.GetRequiredService<IConfiguration>()));
    builder.Services.AddSingleton<Migrator>();
    builder.Services.AddSingleton<SchemaState>();
    builder.Services.AddHostedService<MigrationService>();

    var app = builder.Build();

    // Fail at startup, not on the first request, when the binding is missing.
    app.Services.GetRequiredService<NpgsqlDataSource>();

    app.MapGet("/", () => Results.Ok(new { service = "reference-app", release = Release.Version }));
    Health.Map(app);
    Items.Map(app);

    await app.RunAsync();
    return 0;
}
// HostAbortedException is how the tests' WebApplicationFactory stops Main
// once it has the host; it must pass through.
catch (Exception e) when (e is not OperationCanceledException and not HostAbortedException)
{
    await Console.Error.WriteLineAsync($"fatal: {Fatal.Describe(e)}");
    return 1;
}

// Visible to the tests' WebApplicationFactory.
public partial class Program;
