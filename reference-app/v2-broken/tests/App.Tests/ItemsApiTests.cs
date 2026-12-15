using System.Net;
using System.Net.Http.Json;

namespace App.Tests;

public sealed class ItemsApiTests(TestDatabase db) : IClassFixture<TestDatabase>
{
    private static CancellationToken Ct => TestContext.Current.CancellationToken;

    private sealed record ItemDto(long Id, string Name, string? Note, DateTimeOffset CreatedAt);

    [Fact]
    public async Task Writes_a_row_and_reads_it_back()
    {
        await using var app = db.App();
        using var client = app.CreateClient();
        await Ready.WaitAsync(client, Ct);

        using var created = await client.PostAsJsonAsync("/items", new { name = "first" }, Ct);
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);
        var item = await created.Content.ReadFromJsonAsync<ItemDto>(Ct);
        Assert.NotNull(item);
        Assert.Equal("first", item.Name);
        Assert.Equal($"/items/{item.Id}", created.Headers.Location?.OriginalString);

        var read = await client.GetFromJsonAsync<ItemDto>($"/items/{item.Id}", Ct);
        Assert.Equal(item, read);
    }

    [Fact]
    public async Task Keeps_an_optional_note()
    {
        await using var app = db.App();
        using var client = app.CreateClient();
        await Ready.WaitAsync(client, Ct);

        using var withNote = await client.PostAsJsonAsync("/items", new { name = "noted", note = "a note" }, Ct);
        var noted = await withNote.Content.ReadFromJsonAsync<ItemDto>(Ct);
        Assert.Equal("a note", noted?.Note);

        using var without = await client.PostAsJsonAsync("/items", new { name = "plain" }, Ct);
        var plain = await without.Content.ReadFromJsonAsync<ItemDto>(Ct);
        Assert.Equal("", plain?.Note);
    }

    [Fact]
    public async Task Lists_newest_first()
    {
        await using var app = db.App();
        using var client = app.CreateClient();
        await Ready.WaitAsync(client, Ct);

        foreach (var name in new[] { "older", "newer" })
        {
            using var r = await client.PostAsJsonAsync("/items", new { name }, Ct);
            r.EnsureSuccessStatusCode();
        }

        var list = await client.GetFromJsonAsync<List<ItemDto>>("/items", Ct);
        Assert.NotNull(list);
        Assert.True(list.FindIndex(i => i.Name == "newer") < list.FindIndex(i => i.Name == "older"));
    }

    [Theory]
    [InlineData("")]
    [InlineData("   ")]
    [InlineData(null)]
    public async Task Refuses_an_item_without_a_name(string? name)
    {
        await using var app = db.App();
        using var client = app.CreateClient();
        await Ready.WaitAsync(client, Ct);

        using var r = await client.PostAsJsonAsync("/items", new { name }, Ct);
        Assert.Equal(HttpStatusCode.BadRequest, r.StatusCode);
    }

    [Fact]
    public async Task Answers_404_for_a_missing_row()
    {
        await using var app = db.App();
        using var client = app.CreateClient();
        await Ready.WaitAsync(client, Ct);

        using var r = await client.GetAsync(new Uri("/items/999999999", UriKind.Relative), Ct);
        Assert.Equal(HttpStatusCode.NotFound, r.StatusCode);
    }
}
