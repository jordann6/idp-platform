using System.Text.RegularExpressions;

namespace StatusApi;

// The few values that are copied from the cluster into an answer. Each has to
// fit a narrow shape, or it is left out. No message, reason or error text from
// a controller is ever copied (Texts.cs).
internal sealed partial class Safe(IEnumerable<string> hidden)
{
    // Identifiers with no fixed shape, such as a GCP project ID.
    private readonly string[] _hidden = [.. hidden.Where(h => h.Length >= 4)];

    public string? Revision(string? value) => value is not null && RevisionName().IsMatch(value) && Clean(value) ? value : null;

    public string Owner(string? value) => value is not null && OwnerName().IsMatch(value) && Clean(value) ? value : "unknown";

    // A URL is answered whole or not at all, because a masked one is broken.
    public string? Link(string? url) =>
        url is not null && HttpsUrl().IsMatch(url) && Clean(url) ? url : null;

    private bool Clean(string value) =>
        !Identifier().IsMatch(value) && !_hidden.Any(h => value.Contains(h, StringComparison.OrdinalIgnoreCase));

    [GeneratedRegex(@"\A[a-z0-9][a-zA-Z0-9_-]{0,254}(:[0-9]{1,9})?\z")]
    private static partial Regex RevisionName();

    [GeneratedRegex(@"\A[a-z0-9][a-z0-9-]{0,63}\z")]
    private static partial Regex OwnerName();

    // A host with a letter in its last label, so never an address. No user,
    // port, query or fragment.
    [GeneratedRegex(@"\Ahttps://([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*(/[A-Za-z0-9._/-]*)?\z")]
    private static partial Regex HttpsUrl();

    // An account or project number, a GUID, or an AWS access key ID.
    [GeneratedRegex(@"[0-9]{10,}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}|A(KI|SI|RO|ID)A[A-Z0-9]{12,}", RegexOptions.IgnoreCase)]
    private static partial Regex Identifier();
}
