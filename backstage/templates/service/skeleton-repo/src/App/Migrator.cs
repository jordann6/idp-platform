using System.Reflection;
using Npgsql;

namespace App;

// Applies the SQL files under Migrations/ in name order, each in its own
// transaction, and records them in schema_migrations. A session advisory lock
// serializes instances that start together, so a migration runs once however
// many replicas come up. Versions this build does not know are left alone,
// so an older image rolled back onto a newer schema still starts.
internal sealed class Migrator(NpgsqlDataSource dataSource, ILogger<Migrator> logger)
{
    // Any constant shared by every build of this app.
    private const long LockKey = 7_420_214_001;

    public static IReadOnlyList<(string Version, string Sql)> Known { get; } = Load();

    public async Task<IReadOnlyList<string>> ApplyAsync(CancellationToken ct)
    {
        await using var conn = await dataSource.OpenConnectionAsync(ct);
        await Execute(conn, null, "SELECT pg_advisory_lock(@key)", ct, LockKey);
        try
        {
            await Execute(conn, null,
                "CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())", ct);

            var applied = new HashSet<string>(StringComparer.Ordinal);
            await using (var cmd = new NpgsqlCommand("SELECT version FROM schema_migrations", conn))
            await using (var reader = await cmd.ExecuteReaderAsync(ct))
            {
                while (await reader.ReadAsync(ct))
                {
                    applied.Add(reader.GetString(0));
                }
            }

            var ran = new List<string>();
            foreach (var (version, sql) in Known)
            {
                if (applied.Contains(version))
                {
                    continue;
                }

                await using var tx = await conn.BeginTransactionAsync(ct);
                await Execute(conn, tx, sql, ct);
                await Execute(conn, tx, "INSERT INTO schema_migrations (version) VALUES (@key)", ct, version);
                await tx.CommitAsync(ct);
                Log.MigrationApplied(logger, version);
                ran.Add(version);
            }

            return ran;
        }
        finally
        {
            await Execute(conn, null, "SELECT pg_advisory_unlock(@key)", CancellationToken.None, LockKey);
        }
    }

    private static async Task Execute(NpgsqlConnection conn, NpgsqlTransaction? tx, string sql, CancellationToken ct, object? key = null)
    {
        await using var cmd = new NpgsqlCommand(sql, conn, tx);
        if (key is not null)
        {
            cmd.Parameters.AddWithValue("key", key);
        }

        await cmd.ExecuteNonQueryAsync(ct);
    }

    private static List<(string, string)> Load()
    {
        var assembly = typeof(Migrator).Assembly;
        return assembly.GetManifestResourceNames()
            .Where(n => n.StartsWith("Migrations/", StringComparison.Ordinal) && n.EndsWith(".sql", StringComparison.Ordinal))
            .Order(StringComparer.Ordinal)
            .Select(n => (Path.GetFileNameWithoutExtension(n), Read(assembly, n)))
            .ToList();
    }

    private static string Read(Assembly assembly, string name)
    {
        using var stream = assembly.GetManifestResourceStream(name)
            ?? throw new InvalidOperationException($"missing embedded migration {name}");
        using var reader = new StreamReader(stream);
        return reader.ReadToEnd();
    }
}
