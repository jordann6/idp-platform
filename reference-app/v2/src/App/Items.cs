using Npgsql;

namespace App;

internal sealed record NewItem(string? Name, string? Note);

internal sealed record Item(long Id, string Name, string? Note, DateTimeOffset CreatedAt);

// The rows the reference app writes and reads. Every query names its columns,
// so a later release that adds one does not change what this code reads.
internal static class Items
{
    private const string Columns = "id, name, note, created_at";

    public static void Map(WebApplication app)
    {
        var items = app.MapGroup("/items");

        items.MapPost("/", async (NewItem body, NpgsqlDataSource db, CancellationToken ct) =>
        {
            var name = body.Name?.Trim();
            if (string.IsNullOrEmpty(name) || name.Length > 200)
            {
                return Results.ValidationProblem(new Dictionary<string, string[]>
                {
                    ["name"] = ["name is required and at most 200 characters."],
                });
            }

            if (body.Note is { Length: > 1000 })
            {
                return Results.ValidationProblem(new Dictionary<string, string[]>
                {
                    ["note"] = ["note is at most 1000 characters."],
                });
            }

            await using var cmd = db.CreateCommand($"INSERT INTO items (name, note) VALUES (@name, @note) RETURNING {Columns}");
            cmd.Parameters.AddWithValue("name", name);
            cmd.Parameters.AddWithValue("note", (object?)body.Note ?? DBNull.Value);
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            await reader.ReadAsync(ct);
            var item = Read(reader);
            return Results.Created($"/items/{item.Id}", item);
        });

        items.MapGet("/{id:long}", async (long id, NpgsqlDataSource db, CancellationToken ct) =>
        {
            await using var cmd = db.CreateCommand($"SELECT {Columns} FROM items WHERE id = @id");
            cmd.Parameters.AddWithValue("id", id);
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            return await reader.ReadAsync(ct) ? Results.Ok(Read(reader)) : Results.NotFound();
        });

        items.MapGet("/", async (NpgsqlDataSource db, CancellationToken ct) =>
        {
            await using var cmd = db.CreateCommand($"SELECT {Columns} FROM items ORDER BY id DESC LIMIT 50");
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            var list = new List<Item>();
            while (await reader.ReadAsync(ct))
            {
                list.Add(Read(reader));
            }

            return Results.Ok(list);
        });
    }

    private static Item Read(NpgsqlDataReader r) =>
        new(r.GetInt64(0), r.GetString(1), r.IsDBNull(2) ? null : r.GetString(2), r.GetFieldValue<DateTimeOffset>(3));
}
