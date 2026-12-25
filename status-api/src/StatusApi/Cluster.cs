using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography.X509Certificates;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace StatusApi;

internal enum ReadResult { Found, Missing, Unreadable }

internal sealed record Read(ReadResult Result, JsonNode? Body = null);

// The only code that talks to the Kubernetes API. It can send a TokenReview
// and GETs, and there is no path here for a Secret. Team reads impersonate the
// team's own status-reader ServiceAccount, so Kubernetes RBAC decides what
// they see and the audit log names both accounts (ADR-0031).
internal sealed class Cluster(HttpClient http, Func<string> ownToken, ILogger<Cluster> logger)
{
    public const string Reader = "status-reader";

    private const string ServiceAccountDir = "/var/run/secrets/kubernetes.io/serviceaccount";

    public Task<Read> AsTeamAsync(string team, string path, CancellationToken ct) =>
        GetAsync(path, $"system:serviceaccount:{team}:{Reader}", ct);

    public Task<Read> AsSelfAsync(string path, CancellationToken ct) => GetAsync(path, null, ct);

    // Null means the review could not run, which the caller must not treat as
    // an authenticated or an anonymous user.
    public async Task<JsonNode?> ReviewTokenAsync(string token, string audience, CancellationToken ct)
    {
        using var request = Request(HttpMethod.Post, "/apis/authentication.k8s.io/v1/tokenreviews", null);
        request.Content = JsonContent.Create(new
        {
            apiVersion = "authentication.k8s.io/v1",
            kind = "TokenReview",
            spec = new { token, audiences = new[] { audience } },
        });
        var read = await SendAsync(request, "tokenreviews", ct);
        return read.Result == ReadResult.Found ? read.Body.At("status") : null;
    }

    private async Task<Read> GetAsync(string path, string? impersonate, CancellationToken ct)
    {
        using var request = Request(HttpMethod.Get, path, impersonate);
        return await SendAsync(request, path, ct);
    }

    private HttpRequestMessage Request(HttpMethod method, string path, string? impersonate)
    {
        var request = new HttpRequestMessage(method, new Uri(path, UriKind.Relative));
        // Read each time, because the kubelet rotates the projected token.
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", ownToken());
        if (impersonate is not null)
        {
            request.Headers.Add("Impersonate-User", impersonate);
        }

        return request;
    }

    private async Task<Read> SendAsync(HttpRequestMessage request, string what, CancellationToken ct)
    {
        try
        {
            using var response = await http.SendAsync(request, ct);
            if (response.StatusCode == HttpStatusCode.NotFound)
            {
                return new Read(ReadResult.Missing);
            }

            if (!response.IsSuccessStatusCode)
            {
                Log.Unreadable(logger, what, (int)response.StatusCode);
                return new Read(ReadResult.Unreadable);
            }

            await using var body = await response.Content.ReadAsStreamAsync(ct);
            return new Read(ReadResult.Found, await JsonNode.ParseAsync(body, cancellationToken: ct));
        }
        catch (Exception e) when (e is HttpRequestException or JsonException or IOException
            || (e is OperationCanceledException && !ct.IsCancellationRequested))
        {
            Log.ReadFailed(logger, what, e.GetType().Name);
            return new Read(ReadResult.Unreadable);
        }
    }

    // In-cluster settings. The API server is trusted only through the cluster
    // CA, and the host name is still checked.
    public static HttpClient CreateClient()
    {
        var host = Environment.GetEnvironmentVariable("KUBERNETES_SERVICE_HOST")
            ?? throw new InvalidOperationException("KUBERNETES_SERVICE_HOST is not set; this runs inside the cluster");
        var port = Environment.GetEnvironmentVariable("KUBERNETES_SERVICE_PORT") ?? "443";
        var policy = new X509ChainPolicy
        {
            TrustMode = X509ChainTrustMode.CustomRootTrust,
            RevocationMode = X509RevocationMode.NoCheck,
        };
        policy.CustomTrustStore.ImportFromPemFile($"{ServiceAccountDir}/ca.crt");
        var handler = new SocketsHttpHandler { AllowAutoRedirect = false, UseCookies = false, UseProxy = false };
        handler.SslOptions.CertificateChainPolicy = policy;
        return new HttpClient(handler)
        {
            BaseAddress = new UriBuilder(Uri.UriSchemeHttps, host, int.Parse(port, System.Globalization.CultureInfo.InvariantCulture)).Uri,
            Timeout = TimeSpan.FromSeconds(5),
            MaxResponseContentBufferSize = 2 * 1024 * 1024,
        };
    }

    public static string ReadOwnToken() => File.ReadAllText($"{ServiceAccountDir}/token").Trim();
}

internal static partial class Log
{
    [LoggerMessage(Level = LogLevel.Warning, Message = "Kubernetes read {What} answered {Status}")]
    public static partial void Unreadable(ILogger logger, string what, int status);

    [LoggerMessage(Level = LogLevel.Warning, Message = "Kubernetes read {What} failed: {Error}")]
    public static partial void ReadFailed(ILogger logger, string what, string error);
}
