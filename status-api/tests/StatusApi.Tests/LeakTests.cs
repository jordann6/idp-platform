using System.Text.Json.Nodes;

namespace StatusApi.Tests;

public sealed class LeakTests
{
    private const string Canary = "canary-value-7f3a";

    public static TheoryData<string> Recordings =>
        [.. Directory.GetFiles(Path.Combine(AppContext.BaseDirectory, "Fixtures"), "*.json").Select(f => Path.GetFileNameWithoutExtension(f))];

    // Fills every place an environment or Secret value can sit in the objects
    // this API reads, then looks for them in both routes' answers.
    [Theory]
    [MemberData(nameof(Recordings))]
    public async Task No_environment_or_secret_value_is_answered(string recording)
    {
        using var cluster = new FakeCluster(recording);
        var env = new JsonArray(new JsonObject { ["name"] = "DB_PASSWORD", ["value"] = Canary });
        var runtime = cluster.Runtime;
        runtime["metadata"]!["annotations"]!["note"] = Canary;
        runtime["spec"]!["forProvider"]!["secret"] = new JsonArray(new JsonObject { ["value"] = Canary });
        runtime["status"]!["atProvider"]!["secret"] = new JsonArray(new JsonObject { ["value"] = Canary });
        var image = "ghcr.io/x/y@sha256:" + new string('1', 64);
        runtime["status"]!["atProvider"]!["template"] = new JsonObject
        {
            ["containers"] = new JsonArray(new JsonObject { ["image"] = image, ["env"] = env.DeepClone() }),
            ["container"] = new JsonArray(new JsonObject { ["image"] = image, ["env"] = env.DeepClone() }),
        };
        foreach (var task in cluster.TaskDefinitions)
        {
            task["spec"]!["forProvider"]!["containerDefinitions"] = new JsonArray(new JsonObject
            {
                ["image"] = image,
                ["environment"] = env.DeepClone(),
                ["secrets"] = env.DeepClone(),
            }).ToJsonString();
        }

        if (cluster.AzureState is { } state)
        {
            state["apps"]!["idp-team-data-other"] = new JsonObject { ["release"] = Canary, ["readyRevision"] = Canary };
        }

        cluster.Service["metadata"]!["annotations"] = new JsonObject { ["note"] = Canary };
        cluster.Service["status"]!["extra"] = Canary;
        cluster.Application["status"]!["summary"] = Canary;

        var one = (await cluster.StatusAsync()).ToJsonString();
        var (_, list) = await cluster.GetAsync($"/v1/teams/{cluster.Team}/services", Ask.Token(cluster.Team));
        foreach (var body in new[] { one, list })
        {
            Assert.DoesNotContain(Canary, body, StringComparison.Ordinal);
            // Values the recordings themselves carry.
            foreach (var value in new[] { "10.80.0.3", "ACCOUNT_ID", "idp-platform-test", "arn:aws", "/subscriptions/", "projects/idp", "own-token", "DB_" })
            {
                Assert.DoesNotContain(value, body, StringComparison.OrdinalIgnoreCase);
            }
        }

        Assert.DoesNotContain(cluster.Calls, c => c.Path.Contains("secrets", StringComparison.OrdinalIgnoreCase));
    }

    [Theory]
    [InlineData("account 123456789012 refused", "account <id> refused")]
    [InlineData("role arn:aws:iam::ACCOUNT_ID:role/x failed", "role <arn> failed")]
    [InlineData("GET https://management.azure.com/subscriptions/00000000-0000-0000-0000-000000000000?x=1: 403", "GET <url> 403")]
    [InlineData("scope /subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg", "scope <id>")]
    [InlineData("tenant 00000000-0000-0000-0000-000000000000", "tenant <id>")]
    [InlineData("projects/my-proj-1/locations/us-east1", "projects/<project>/locations/us-east1")]
    [InlineData("denied on my-project-77", "denied on <project>")]
    [InlineData("sa x@my-project-77.iam.gserviceaccount.com", "sa <account>")]
    [InlineData("dial tcp 10.0.3.7:5432: refused", "dial tcp <address>:5432: refused")]
    [InlineData("dial tcp [fd00:ec2::254]:80", "dial tcp [<address>]:80")]
    [InlineData("at 12:30:45 revision web-a-00003-def digest 1.36.4", "at 12:30:45 revision web-a-00003-def digest 1.36.4")]
    public void Messages_are_masked(string message, string expected) =>
        Assert.Equal(expected, new Mask(["my-project-77"]).Text(message));

    [Fact]
    public void A_message_is_never_longer_than_the_contract_allows() =>
        Assert.Equal(512, new Mask([]).Text(new string('x', 5000)).Length);

    [Theory]
    [InlineData("https://web-a.team-demo.apps.jordandesigns.io", true)]
    [InlineData("https://web-a-123456789012.us-east1.run.app", false)]
    [InlineData("http://web-a.example.com", false)]
    [InlineData("https://10.0.0.1/", false)]
    [InlineData("https://user:pass@example.com/", false)]
    public void A_url_is_whole_or_absent(string url, bool answered) =>
        Assert.Equal(answered ? url : null, new Mask([]).Link(url));

    [Fact]
    public async Task A_provider_error_is_masked_end_to_end()
    {
        using var cluster = new FakeCluster("gcp-failed");
        cluster.Condition("ReleaseReady")["message"] =
            "Cloud Run: project idp-platform-test, number 123456789012, https://console.cloud.google.com/logs?project=idp-platform-test from 203.0.113.9";
        var message = (await cluster.StatusAsync())["release"]!["message"]!.GetValue<string>();
        Assert.Equal("Cloud Run: project <project>, number <id>, <url> from <address>", message);
    }
}
