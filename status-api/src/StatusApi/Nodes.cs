using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace StatusApi;

// Reads that never throw on a missing or oddly typed field, because a
// half-written object is normal while Crossplane works on it.
internal static class Nodes
{
    public static JsonNode? At(this JsonNode? node, params ReadOnlySpan<string> path)
    {
        foreach (var key in path)
        {
            node = node is JsonObject o ? o[key] : null;
        }

        return node;
    }

    public static string? Text(this JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() == JsonValueKind.String && v.GetValue<string>() is { Length: > 0 } s ? s : null;

    public static long? Number(this JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() == JsonValueKind.Number && v.TryGetValue<long>(out var n) ? n : null;

    public static bool True(this JsonNode? node) => node is JsonValue v && v.GetValueKind() == JsonValueKind.True;

    public static IEnumerable<JsonNode> Items(this JsonNode? node) => node is JsonArray a ? a.OfType<JsonNode>() : [];

    public static DateTimeOffset? Time(this JsonNode? node) =>
        DateTimeOffset.TryParse(node.Text(), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var t) ? t : null;

    public static JsonNode? Condition(this JsonNode? obj, string type) =>
        obj.At("status", "conditions").Items().FirstOrDefault(c => c["type"].Text() == type);

    public static bool Deleting(this JsonNode? obj) => obj.At("metadata", "deletionTimestamp") is not null;

    // The composed resource of a kind that a claim names now. One it has
    // replaced is not named any more, even while it still exists.
    public static string? Composed(this JsonNode? claim, string group, string kind) =>
        claim.At("spec", "crossplane", "resourceRefs").Items()
            .Where(r => r["kind"].Text() == kind && (r["apiVersion"].Text() ?? "").StartsWith(group + "/", StringComparison.Ordinal))
            .Select(r => r["name"].Text()).FirstOrDefault();

    public static string? Digest(this string? image) =>
        image?.LastIndexOf("@sha256:", StringComparison.Ordinal) is >= 0 and var i && image.Length == i + 72
            && image[(i + 8)..].All(char.IsAsciiHexDigitLower)
            ? image[(i + 1)..]
            : null;

    public static string? LastSegment(this string? path, char separator) => path?[(path.LastIndexOf(separator) + 1)..];
}
