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

    private List<JsonNode> _claims;

    // Holds every TokenReview until it is released.
    public TaskCompletionSource? HoldReviews { get; set; }

    // Holds every read until it is released, to fill the gates.
    public TaskCompletionSource? Hold { get; set; }

    public Limits Limits { get; set; } = new();

    public ConcurrentQueue<Call> Calls { get; } = [];

    public IEnumerable<Call> Reads => Calls.Where(c => c.Method == "GET");

    public JsonNode Service { get; private set; } = null!;

    public JsonNode Application { get; }

    public JsonNode Deployments { get; }

    public string Team { get; }

    public bool TokenReviewFails { get; set; }

    public bool ReviewSaysAuthenticated { get; set; } = true;

    public string ReviewedAudience { get; set; } = Caller.Audience;

    public FakeCluster(string recording)
    {
        var doc = JsonNode.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "Fixtures", recording + ".json")))!;
        Service = doc["service"]!;
        Team = Service["metadata"]!["namespace"]!.GetValue<string>();
        _claims = [Service];
        _objects[$"{Claims}/{Name}"] = Service;
        foreach (var m in doc["managed"]!.AsArray().OfType<JsonNode>())
        {
            var plural = m["kind"]!.GetValue<string>().ToLowerInvariant() + "s";
            _objects[$"/apis/{m["apiVersion"]}/namespaces/{Team}/{plural}/{m["metadata"]!["name"]}"] = m;
        }

        _objects[$"/apis/ecs.aws.m.upbound.io/v1beta1/namespaces/{Team}/taskdefinitions"] =
            new JsonObject { ["items"] = new JsonArray([.. doc["managed"]!.AsArray().OfType<JsonNode>().Where(IsTask).Select(m => m.DeepClone())]) };

        AzureState = AddState(AzureReadiness.State, "azureReleases", doc["azureState"]);
        AwsState = AddState(AwsReadiness.State, "awsReleases", doc["awsState"]);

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

    public JsonNode Managed(string kind) => _objects.Single(o => o.Value["kind"]?.GetValue<string>() == kind).Value;

    public IEnumerable<JsonNode> TaskDefinitions =>
        _objects[$"/apis/ecs.aws.m.upbound.io/v1beta1/namespaces/{Team}/taskdefinitions"]["items"]!.AsArray().OfType<JsonNode>();

    private static bool IsTask(JsonNode m) => m["kind"]!.GetValue<string>() == "TaskDefinition";

    public JsonNode? AzureState { get; }

    public JsonNode? AwsState { get; }

    public static void ReadAt(JsonNode releases, TimeSpan ago, TimeSpan left)
    {
        releases["observedAt"] = Stamp(Now - ago);
        releases["expiresAt"] = Stamp(Now + left);
    }

    private JsonNode? AddState(string name, string key, JsonNode? state)
    {
        if (state is null)
        {
            return null;
        }

        // The render cases name times relative to the run. An expired
        // reading keeps its own.
        var releases = state["data"]![key]!;
        var until = releases["expiresAt"]!.GetValue<string>();
        if (until.StartsWith("__IN_", StringComparison.Ordinal))
        {
            ReadAt(releases, TimeSpan.FromMinutes(1), until == "__IN_1_HOUR__" ? TimeSpan.FromHours(1) : TimeSpan.FromMinutes(4));
        }

        _objects[Reading.Path(name)] = state;
        return releases;
    }

    // One of the readings the real checker built, exactly as it wrote it
    // (tests/make-aws-readings.py).
    public JsonNode UseAwsReading(string name)
    {
        var releases = JsonNode.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "Readings", "aws.json")))![name]!.DeepClone();
        _objects[Reading.Path("aws-release-state")] = new JsonObject { ["data"] = new JsonObject { ["awsReleases"] = releases } };
        return releases;
    }

    // A cluster without this checker.
    public void RemoveState(string name) => _objects.Remove(Reading.Path(name));

    public void AddEmptyState(string name) => _objects[Reading.Path(name)] = new JsonObject { ["data"] = new JsonObject() };

    // Adds copies of the claim, so a list has this many services.
    public void Grow(int services) => _claims = [.. Enumerable.Range(0, services).Select(i =>
    {
        var copy = Service.DeepClone();
        copy["metadata"]!["name"] = $"svc-{i}";
        return copy;
    })];

    private static string Stamp(DateTimeOffset at) => at.UtcDateTime.ToString("s") + "Z";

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
        s.AddSingleton(Limits);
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
            Assert.Contains("&labelSelector=crossplane.io%2Fcomposite%3D", request.RequestUri.Query, StringComparison.Ordinal);
        }

        if (path == "/apis/authentication.k8s.io/v1/tokenreviews")
        {
            if (HoldReviews is not null)
            {
                await HoldReviews.Task.WaitAsync(cancellationToken);
            }

            return TokenReviewFails
                ? new(HttpStatusCode.InternalServerError)
                : Answer(Review(JsonNode.Parse(await request.Content!.ReadAsStringAsync(cancellationToken))!));
        }

        Assert.Equal(HttpMethod.Get, request.Method);
        var allowed = path.Contains("/namespaces/crossplane-system/", StringComparison.Ordinal) || path.Contains("/environmentconfigs/", StringComparison.Ordinal)
            ? impersonated is null
            : impersonated == $"system:serviceaccount:{Team}:status-reader";
        if (Hold is not null)
        {
            await Hold.Task.WaitAsync(cancellationToken);
        }

        if (path == Claims && allowed && !_refused.Any(r => path.Contains(r, StringComparison.Ordinal)))
        {
            return Answer(Page(request.RequestUri.Query));
        }

        return !allowed || _refused.Any(r => path.Contains(r, StringComparison.Ordinal))
            ? new(HttpStatusCode.Forbidden)
            : _objects.TryGetValue(path, out var o) ? Answer(o) : new(HttpStatusCode.NotFound);
    }

    // Pages the claims the way the API server does, with limit and continue.
    private JsonObject Page(string query)
    {
        var q = System.Web.HttpUtility.ParseQueryString(query);
        var limit = int.Parse(q["limit"]!, System.Globalization.CultureInfo.InvariantCulture);
        Assert.InRange(limit, 1, Limits.PageSize);
        var from = int.Parse(q["continue"] ?? "0", System.Globalization.CultureInfo.InvariantCulture);
        var page = new JsonObject { ["items"] = new JsonArray([.. _claims.Skip(from).Take(limit).Select(c => c.DeepClone())]), ["metadata"] = new JsonObject() };
        if (from + limit < _claims.Count)
        {
            page["metadata"]!["continue"] = (from + limit).ToString(System.Globalization.CultureInfo.InvariantCulture);
        }

        return page;
    }

    // Believes the subject of any test token whose signature says "good".
    private JsonObject Review(JsonNode review)
    {
        Assert.Equal(Caller.Audience, review["spec"]!["audiences"]![0]!.GetValue<string>());
        var parts = review["spec"]!["token"]!.GetValue<string>().Split('.');
        var user = JsonNode.Parse(System.Buffers.Text.Base64Url.DecodeFromChars(parts[1]))!["sub"]!.GetValue<string>();
        return new JsonObject
        {
            ["status"] = parts[2] != "good"
                ? new JsonObject { ["error"] = "invalid signature" }
                : new JsonObject
                {
                    ["authenticated"] = ReviewSaysAuthenticated,
                    ["user"] = new JsonObject { ["username"] = user },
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

    public static string Token(string team) => TokenFor($"system:serviceaccount:{team}:status-caller");

    public static string TokenFor(string user, string audience = Caller.Audience, int minutesLeft = 10, string signature = "good") =>
        "e30." + System.Buffers.Text.Base64Url.EncodeToString(Encoding.UTF8.GetBytes(new JsonObject
        {
            ["sub"] = user,
            ["aud"] = new JsonArray(audience),
            ["exp"] = FakeCluster.Now.AddMinutes(minutesLeft).ToUnixTimeSeconds(),
        }.ToJsonString())) + "." + signature;

    // Every answer under /v1 is also written to STATUS_RESPONSES, where check-status-api.sh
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
        if (body.Length > 0 && path.StartsWith("/v1/", StringComparison.Ordinal)
            && Environment.GetEnvironmentVariable("STATUS_RESPONSES") is { Length: > 0 } dir)
        {
            await File.WriteAllTextAsync(Path.Combine(dir, $"{Interlocked.Increment(ref _saved)}-{(int)response.StatusCode}.json"), body, TestContext.Current.CancellationToken);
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
