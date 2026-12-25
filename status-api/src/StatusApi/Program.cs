using StatusApi;

// Read-only status API for the platform contract (contracts/README.md,
// ADR-0031). It holds no cloud credential and keeps no state.
var port = Environment.GetEnvironmentVariable("PORT") is { Length: > 0 } p ? p : "8080";

// PID 1 in its container, so every startup failure ends here with one line
// and exit 1, the same as the reference app.
try
{
    var builder = WebApplication.CreateSlimBuilder(args);
    builder.WebHost.UseUrls($"http://0.0.0.0:{port}");
    builder.WebHost.ConfigureKestrel(k =>
    {
        k.AddServerHeader = false;
        k.Limits.MaxConcurrentConnections = Limits.MaxConnections;
        k.Limits.MaxRequestBodySize = 0;
        k.Limits.MaxRequestHeadersTotalSize = 16 * 1024;
        k.Limits.RequestHeadersTimeout = TimeSpan.FromSeconds(5);
        k.Limits.KeepAliveTimeout = TimeSpan.FromSeconds(30);
    });
    builder.Logging.AddSimpleConsole(o => o.SingleLine = true);
    // No request lines in the log, because a caller can put a token in a query.
    builder.Logging.AddFilter("Microsoft.AspNetCore", LogLevel.Warning);
    builder.Logging.AddFilter("System.Net.Http", LogLevel.Warning);
    builder.Services.ConfigureHttpJsonOptions(o => Json.Configure(o.SerializerOptions));
    builder.Services.AddSingleton(TimeProvider.System);
    builder.Services.AddSingleton(sp => new Cluster(Cluster.CreateClient(), Cluster.ReadOwnToken, sp.GetRequiredService<ILogger<Cluster>>()));
    builder.Services.AddSingleton<Limits>();
    builder.Services.AddSingleton<Services>();

    var app = builder.Build();

    // Fail at startup, not on the first request, outside a cluster.
    app.Services.GetRequiredService<Cluster>();

    app.MapGet("/healthz", () => Results.Ok(new { status = "ok" }));
    Services.Map(app);

    await app.RunAsync();
    return 0;
}
// HostAbortedException is how the tests' WebApplicationFactory stops Main.
catch (Exception e) when (e is not OperationCanceledException and not HostAbortedException)
{
    await Console.Error.WriteLineAsync($"fatal: {e.GetType().Name}: {e.Message}");
    return 1;
}

// Visible to the tests' WebApplicationFactory.
public partial class Program;
