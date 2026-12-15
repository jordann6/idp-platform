using Microsoft.Extensions.Logging.Abstractions;
using Npgsql;

namespace App.Tests;

public sealed class MigrationTests(TestDatabase db) : IClassFixture<TestDatabase>
{
    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private Migrator Migrator() => new(db.DataSource, NullLogger<Migrator>.Instance);

    private async Task<long> Count(string sql)
    {
        await using var cmd = db.DataSource.CreateCommand(sql);
        return (long)(await cmd.ExecuteScalarAsync(Ct))!;
    }

    // One test, in order: the class shares one database.
    [Fact]
    public async Task Applies_each_migration_once_across_instances_and_tolerates_a_newer_schema()
    {
        // Three instances starting together: the advisory lock lets one apply.
        var runs = await Task.WhenAll(Enumerable.Range(0, 3).Select(_ => Migrator().ApplyAsync(Ct)));
        Assert.Equal(App.Migrator.Known.Count, runs.Sum(r => r.Count));
        Assert.Equal(App.Migrator.Known.Count, await Count("SELECT count(*) FROM schema_migrations"));

        // A second start finds the schema current.
        Assert.Empty(await Migrator().ApplyAsync(Ct));

        // A rollback: an older image meets a version only a later release knows.
        await using (var cmd = db.DataSource.CreateCommand("INSERT INTO schema_migrations (version) VALUES ('9999_from_a_later_release')"))
        {
            await cmd.ExecuteNonQueryAsync(Ct);
        }

        Assert.Empty(await Migrator().ApplyAsync(Ct));
    }

    [Fact]
    public void Ships_its_migrations_in_order()
    {
        var versions = App.Migrator.Known.Select(m => m.Version).ToList();
        Assert.NotEmpty(versions);
        Assert.Equal(versions.Order(StringComparer.Ordinal), versions);
        Assert.StartsWith("0001_", versions[0], StringComparison.Ordinal);
    }

    [Fact]
    public async Task Reports_a_failed_statement_without_the_connection()
    {
        await using var bad = NpgsqlDataSource.Create(new NpgsqlConnectionStringBuilder
        {
            Host = "127.0.0.1",
            Port = 1,
            Database = "x",
            Username = "x",
            Password = "secret-value",
            Timeout = 1,
        });
        var e = await Assert.ThrowsAnyAsync<NpgsqlException>(() => new Migrator(bad, NullLogger<Migrator>.Instance).ApplyAsync(Ct));
        var reason = SchemaState.Describe(e);
        Assert.DoesNotContain("secret-value", reason, StringComparison.Ordinal);
        Assert.DoesNotContain("127.0.0.1", reason, StringComparison.Ordinal);
    }
}
