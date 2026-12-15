using Microsoft.AspNetCore.Mvc.Testing;
using Npgsql;

namespace App.Tests;

// A throwaway database on the Postgres the run provides (the CI service
// container, or a local one), named from the DB_ variables the app itself
// reads. Each test class gets its own, so tests never see each other's rows.
public sealed class TestDatabase : IAsyncLifetime
{
    private readonly NpgsqlConnectionStringBuilder admin = new()
    {
        Host = Env("DB_HOST"),
        Port = int.TryParse(Environment.GetEnvironmentVariable("DB_PORT"), out var port) ? port : 5432,
        Username = Env("DB_USER"),
        Password = Environment.GetEnvironmentVariable("DB_PASSWORD"),
        Database = Environment.GetEnvironmentVariable("DB_NAME") ?? "postgres",
        SslMode = SslMode.Disable,
        Pooling = false,
    };

    public string Name { get; } = $"t_{Guid.NewGuid():N}";

    public NpgsqlDataSource DataSource { get; private set; } = null!;

    public IDictionary<string, string?> Settings => new Dictionary<string, string?>
    {
        ["DB_HOST"] = admin.Host,
        ["DB_PORT"] = admin.Port.ToString(System.Globalization.CultureInfo.InvariantCulture),
        ["DB_NAME"] = Name,
        ["DB_USER"] = admin.Username,
        ["DB_PASSWORD"] = admin.Password,
        ["DB_SSLMODE"] = "disable",
    };

    public async ValueTask InitializeAsync()
    {
        await using (var conn = new NpgsqlConnection(admin.ConnectionString))
        {
            await conn.OpenAsync();
            await using var cmd = new NpgsqlCommand($"CREATE DATABASE {Name}", conn);
            await cmd.ExecuteNonQueryAsync();
        }

        DataSource = NpgsqlDataSource.Create(new NpgsqlConnectionStringBuilder(admin.ConnectionString) { Database = Name, Pooling = true });
    }

    public async ValueTask DisposeAsync()
    {
        await DataSource.DisposeAsync();
        await using var conn = new NpgsqlConnection(admin.ConnectionString);
        await conn.OpenAsync();
        await using var cmd = new NpgsqlCommand($"DROP DATABASE IF EXISTS {Name} WITH (FORCE)", conn);
        await cmd.ExecuteNonQueryAsync();
    }

    public WebApplicationFactory<Program> App(IDictionary<string, string?>? overrides = null) =>
        new WebApplicationFactory<Program>().WithWebHostBuilder(b =>
        {
            foreach (var (key, value) in overrides ?? Settings)
            {
                b.UseSetting(key, value);
            }
        });

    private static string Env(string key) =>
        Environment.GetEnvironmentVariable(key) is { Length: > 0 } v
            ? v
            : throw new InvalidOperationException($"{key} is not set; the tests need a Postgres (see README).");
}
