using Npgsql;

namespace App;

// The connection comes from the Database binding (ADR-0029): DB_HOST, DB_PORT,
// DB_NAME, DB_USER, and DB_SSLMODE as plain values, DB_PASSWORD from the
// cloud's secret store. Nothing is read from a file or baked into the image.
internal static class Database
{
    public static NpgsqlDataSource Create(IConfiguration config)
    {
        var builder = new NpgsqlConnectionStringBuilder
        {
            Host = Required(config, "DB_HOST"),
            Port = int.TryParse(config["DB_PORT"], out var port) ? port : 5432,
            Database = Required(config, "DB_NAME"),
            Username = Required(config, "DB_USER"),
            Password = config["DB_PASSWORD"],
            SslMode = SslModeFrom(config["DB_SSLMODE"]),
            Timeout = 5,
            CommandTimeout = 15,
            ApplicationName = "app",
            // Managed PostgreSQL on all three clouds uses TLS, never GSSAPI,
            // and the runtime image has no Kerberos library to probe with.
            GssEncryptionMode = GssEncryptionMode.Disable,
        };
        return NpgsqlDataSource.Create(builder);
    }

    public static bool IsConfigured(IConfiguration config) =>
        !string.IsNullOrEmpty(config["DB_HOST"]);

    private static string Required(IConfiguration config, string key) =>
        config[key] is { Length: > 0 } value
            ? value
            : throw new InvalidOperationException($"{key} is not set; bind the service to a Database with databaseRef.");

    // libpq spellings, as the binding sets them. Anything unknown fails rather
    // than silently connecting without TLS.
    private static SslMode SslModeFrom(string? value) => value switch
    {
        null or "" or "require" => SslMode.Require,
        "verify-full" => SslMode.VerifyFull,
        "verify-ca" => SslMode.VerifyCA,
        "disable" => SslMode.Disable,
        _ => throw new InvalidOperationException($"DB_SSLMODE {value} is not one of require, verify-ca, verify-full, disable."),
    };
}
