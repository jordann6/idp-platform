using System.Net;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace StatusApi;

// Every string that came from the cluster passes through here before it is
// answered. The Compositions already sanitize what they write, and this does
// not rely on it, because the GCP message leaked the project ID until #64.
internal sealed partial class Mask(IEnumerable<string> literals)
{
    private const int MaxLength = 512;

    // Cloud identifiers with no fixed shape (a GCP project ID), longest first.
    private readonly string[] _literals = [.. literals.Where(l => l.Length >= 4).Distinct().OrderByDescending(l => l.Length)];

    // Project IDs named by the managed resources themselves, plus any the
    // deployment adds in MASK_LITERALS.
    public static Mask For(IEnumerable<string> configured, params IEnumerable<JsonNode?> objects)
    {
        var found = new List<string>(configured);
        foreach (var node in objects)
        {
            if (node?.At("spec", "forProvider", "project").Text() is { } project)
            {
                found.Add(project);
            }

            if (node?["status"]?["atProvider"]?.ToJsonString() is { } observed)
            {
                found.AddRange(ProjectPath().Matches(observed).Select(m => m.Groups[1].Value));
            }
        }

        return new Mask(found);
    }

    public string Text(string? value)
    {
        if (string.IsNullOrEmpty(value))
        {
            return "";
        }

        var s = Url().Replace(value, "<url>");
        s = Arn().Replace(s, "<arn>");
        s = AzurePath().Replace(s, "<id>");
        s = Email().Replace(s, "<account>");
        s = Guid().Replace(s, "<id>");
        s = ProjectPath().Replace(s, "projects/<project>");
        foreach (var literal in _literals)
        {
            s = s.Replace(literal, "<project>", StringComparison.OrdinalIgnoreCase);
        }

        s = Ipv4().Replace(s, "<address>");
        s = Ipv6().Replace(s, m => IPAddress.TryParse(m.Value, out _) ? "<address>" : m.Value);
        s = LongNumber().Replace(s, "<id>");
        s = Space().Replace(s, " ").Trim();
        return s.Length <= MaxLength ? s : s[..MaxLength];
    }

    // A URL is answered whole or not at all, because a masked one is broken.
    public string? Link(string? url) =>
        Uri.TryCreate(url, UriKind.Absolute, out var uri) && uri.Scheme == Uri.UriSchemeHttps
            && uri.UserInfo.Length == 0 && uri.Query.Length == 0
            && Text(uri.Host + " " + uri.AbsolutePath) == Space().Replace(uri.Host + " " + uri.AbsolutePath, " ").Trim()
            ? url
            : null;

    [GeneratedRegex(@"\b[a-z][a-z0-9+.-]*://[^\s'""<>]+", RegexOptions.IgnoreCase)]
    private static partial Regex Url();

    [GeneratedRegex(@"\barn:aws[^\s'"")\],]*", RegexOptions.IgnoreCase)]
    private static partial Regex Arn();

    [GeneratedRegex(@"/(subscriptions|tenants)/[^\s'"")\],]*", RegexOptions.IgnoreCase)]
    private static partial Regex AzurePath();

    [GeneratedRegex(@"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+")]
    private static partial Regex Email();

    [GeneratedRegex(@"\b[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\b")]
    private static partial Regex Guid();

    [GeneratedRegex(@"\bprojects/([a-zA-Z0-9:._-]+)")]
    private static partial Regex ProjectPath();

    [GeneratedRegex(@"(?<![\d.])\d{1,3}(\.\d{1,3}){3}(?![\d.]*\d)")]
    private static partial Regex Ipv4();

    // A candidate only, a clock time looks the same until it is parsed.
    [GeneratedRegex(@"(?<![\w:])[0-9a-fA-F]{0,4}(:[0-9a-fA-F]{0,4}){2,7}(?![\w:])")]
    private static partial Regex Ipv6();

    // An AWS account is 12 digits and a GCP project number 10 or more.
    [GeneratedRegex(@"(?<![0-9a-fA-F])\d{10,}(?![0-9a-fA-F])")]
    private static partial Regex LongNumber();

    [GeneratedRegex(@"\s+")]
    private static partial Regex Space();
}
