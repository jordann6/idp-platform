using System.Collections.Concurrent;
using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;

namespace StatusApi.Tests;

internal sealed record Call(string Method, string Path, string? As);

// A Kubernetes API holding recorded objects. It refuses a team read that does
// not impersonate that team's status-reader, the way RBAC would, and it
// records every call so a test can prove nothing was read.
internal sealed class FakeCluster : HttpMessageHandler
{
    public static readonly DateTimeOffset Now = new(2026, 12, 24, 12, 0, 0, TimeSpan.Zero);

    private static readonly string[] Controllers =
    [
        "crossplane", "crossplane-rbac-manager", "provider-aws-ecs-0a1b2c3d4e5f",
        "provider-azure-containerapp-0a1b2c3d4e5f", "provider-gcp-cloudrun-0a1b2c3d4e5f",
    ];

    private readonly Dictionary<string, JsonNode> _objects = [];
    private readonly HashSet<string> _refused = [];

    public ConcurrentQueue<Call> Calls { get; } = [];

    public IEnumerable<Call> Reads => Calls.Where(c => c.Method == "GET");

    public JsonNode Service { get; private set; } = null!;

    public JsonNode Application { get; }

    public JsonNode Deployments { get; }

    public string Team { get; }

    public bool TokenReviewFails { get; set; }

    public string ReviewedAudience { get; set; } = Caller.Audience;

    public FakeCluster(string recording)
    {
        var doc = JsonNode.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "Fixtures", recording + ".json")))!;
        Service = doc["service"]!;
        Team = Service["metadata"]!["namespace"]!.GetValue<string>();
        _objects[Claims] = new JsonObject { ["items"] = new JsonArray(Service.DeepClone()) };
        _objects[$"{Claims}/{Name}"] = Service;
        foreach (var m in doc["managed"]!.AsArray().OfType<JsonNode>())
        {
            var plural = m["kind"]!.GetValue<string>().ToLowerInvariant() + "s";
            _objects[$"/apis/{m["apiVersion"]}/namespaces/{Team}/{plural}/{m["metadata"]!["name"]}"] = m;
        }

        _objects[$"/apis/ecs.aws.m.upbound.io/v1beta1/namespaces/{Team}/taskdefinitions"] =
            new JsonObject { ["items"] = new JsonArray([.. doc["managed"]!.AsArray().OfType<JsonNode>().Where(IsTask).Select(m => m.DeepClone())]) };

        if (doc["azureState"] is { } state)
        {
            AzureState = state["data"]!["azureReleases"]!;
            // The render cases use times of 2024 and 2099. An expired reading
            // stays expired, and a current one is made a minute old.
            if (!AzureState["expiresAt"]!.GetValue<string>().StartsWith("2024", StringComparison.Ordinal))
            {
                ReadAzureAt(TimeSpan.FromMinutes(1));
            }

            _objects[AzureReadiness.StatePath] = state;
        }

        Application = new JsonObject
        {
            ["spec"] = new JsonObject
            {
                ["source"] = new JsonObject
                {
                    ["repoURL"] = "https://github.com/jordann6/idp-platform.git",
                    ["path"] = $"claims/{Team}",
                    ["targetRevision"] = "main",
                },
            },
            ["status"] = new JsonObject
            {
                ["reconciledAt"] = Now.AddMinutes(-2).ToString("O"),
                ["resources"] = new JsonArray(new JsonObject
                {
                    ["group"] = "platform.jordandesigns.io",
                    ["kind"] = "WebService",
                    ["name"] = Name,
                    ["status"] = "Synced",
                }),
            },
        };
        _objects[$"/apis/argoproj.io/v1alpha1/namespaces/argocd/applications/{Team}"] = Application;
        Deployments = new JsonObject
        {
            ["items"] = new JsonArray([.. Controllers.Select(n => new JsonObject
            {
                ["metadata"] = new JsonObject { ["name"] = n },
                ["status"] = new JsonObject { ["availableReplicas"] = 1 },
            })]),
        };
        _objects["/apis/apps/v1/namespaces/crossplane-system/deployments"] = Deployments;
    }

    public string Name => Service["metadata"]!["name"]!.GetValue<string>();

    public string Claims => $"/apis/platform.jordandesigns.io/v1alpha1/namespaces/{Service["metadata"]!["namespace"]}/webservices";

    public JsonNode Runtime => _objects.Single(o => o.Value["kind"]?.GetValue<string>() is "Service" or "ContainerApp" or "V2Service").Value;

    public IEnumerable<JsonNode> TaskDefinitions =>
        _objects[$"/apis/ecs.aws.m.upbound.io/v1beta1/namespaces/{Team}/taskdefinitions"]["items"]!.AsArray().OfType<JsonNode>();

    private static bool IsTask(JsonNode m) => m["kind"]!.GetValue<string>() == "TaskDefinition";

    public JsonNode? AzureState { get; }

    public void ReadAzureAt(TimeSpan ago)
    {
        AzureState!["observedAt"] = (Now - ago).UtcDateTime.ToString("s") + "Z";
        AzureState["expiresAt"] = (Now - ago).AddMinutes(5).UtcDateTime.ToString("s") + "Z";
    }

    public void AddEmptyAzureState() => _objects[AzureReadiness.StatePath] = new JsonObject { ["data"] = new JsonObject() };

    public void Refuse(string pathPart) => _refused.Add(pathPart);

    public JsonNode Condition(string type) =>
        Service["status"]!["conditions"]!.AsArray().Single(c => c!["type"]!.GetValue<string>() == type)!;

    public void Stop(string deployment)
    {
        foreach (var d in Deployments["items"]!.AsArray().Where(d => d!["metadata"]!["name"]!.GetValue<string>().StartsWith(deployment, StringComparison.Ordinal)))
        {
            d!["status"]!["availableReplicas"] = 0;
        }
    }

    public WebApplicationFactory<Program> App() => new WebApplicationFactory<Program>().WithWebHostBuilder(b => b.ConfigureTestServices(s =>
    {
        s.AddSingleton<TimeProvider>(new FixedClock());
#pragma warning disable CA2000 // the factory's container disposes nothing here, and the handler is this object
        s.AddSingleton(new Cluster(new HttpClient(this, false) { BaseAddress = new Uri("https://kubernetes.test") }, () => "own-token", NullLogger<Cluster>.Instance));
#pragma warning restore CA2000
    }));

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        var path = request.RequestUri!.AbsolutePath;
        var impersonated = request.Headers.TryGetValues("Impersonate-User", out var users) ? users.Single() : null;
        Calls.Enqueue(new(request.Method.Method, path, impersonated));
        Assert.Equal("own-token", request.Headers.Authorization!.Parameter);
        if (path.EndsWith("/taskdefinitions", StringComparison.Ordinal))
        {
            Assert.Equal($"?labelSelector=crossplane.io%2Fcomposite%3D{Name}", request.RequestUri.Query);
        }

        if (path == "/apis/authentication.k8s.io/v1/tokenreviews")
        {
            return TokenReviewFails
                ? new(HttpStatusCode.InternalServerError)
                : Answer(Review(JsonNode.Parse(await request.Content!.ReadAsStringAsync(cancellationToken))!));
        }

        Assert.Equal(HttpMethod.Get, request.Method);
        var allowed = path.Contains("/namespaces/crossplane-system/", StringComparison.Ordinal) || path == AzureReadiness.StatePath
            ? impersonated is null
            : impersonated == $"system:serviceaccount:{Team}:status-reader";
        return !allowed || _refused.Any(r => path.Contains(r, StringComparison.Ordinal))
            ? new(HttpStatusCode.Forbidden)
            : _objects.TryGetValue(path, out var o) ? Answer(o) : new(HttpStatusCode.NotFound);
    }

    // A test token is the user name it stands for; "expired" is not valid.
    private JsonObject Review(JsonNode review)
    {
        Assert.Equal(Caller.Audience, review["spec"]!["audiences"]![0]!.GetValue<string>());
        var token = review["spec"]!["token"]!.GetValue<string>();
        return new JsonObject
        {
            ["status"] = token == "expired"
                ? new JsonObject { ["error"] = "token has expired" }
                : new JsonObject
                {
                    ["authenticated"] = true,
                    ["user"] = new JsonObject { ["username"] = token },
                    ["audiences"] = new JsonArray(ReviewedAudience),
                },
        };
    }

    private static HttpResponseMessage Answer(JsonNode body) =>
        new(HttpStatusCode.OK) { Content = new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json") };

    private sealed class FixedClock : TimeProvider
    {
        public override DateTimeOffset GetUtcNow() => Now;
    }
}

internal static class Ask
{
    private static int _saved;

    public static string Token(string team) => $"system:serviceaccount:{team}:status-caller";

    // Every 200 is also written to STATUS_RESPONSES, where check-status-api.sh
    // validates it against the contract schema with the contract's validator.
    public static async Task<(HttpStatusCode Status, string Body)> GetAsync(
        this FakeCluster cluster, string path, string? token = null, Action<HttpRequestMessage>? change = null)
    {
        await using var app = cluster.App();
        using var client = app.CreateClient();
        using var request = new HttpRequestMessage(HttpMethod.Get, path);
        if (token is not null)
        {
            request.Headers.TryAddWithoutValidation("Authorization", $"Bearer {token}");
        }

        change?.Invoke(request);
        using var response = await client.SendAsync(request, TestContext.Current.CancellationToken);
        var body = await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken);
        if (response.StatusCode == HttpStatusCode.OK && path.StartsWith("/v1/", StringComparison.Ordinal)
            && Environment.GetEnvironmentVariable("STATUS_RESPONSES") is { Length: > 0 } dir)
        {
            await File.WriteAllTextAsync(Path.Combine(dir, $"{Interlocked.Increment(ref _saved)}.json"), body, TestContext.Current.CancellationToken);
        }

        return (response.StatusCode, body);
    }

    public static async Task<JsonNode> StatusAsync(this FakeCluster cluster)
    {
        var (status, body) = await cluster.GetAsync($"/v1/teams/{cluster.Team}/services/{cluster.Name}", Token(cluster.Team));
        Assert.Equal(HttpStatusCode.OK, status);
        return JsonNode.Parse(body)!;
    }
}
