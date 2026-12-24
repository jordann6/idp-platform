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

        if (cluster.AwsState is { } aws)
        {
            var services = aws["services"]!.AsObject();
            foreach (var entry in services)
            {
                entry.Value!["reason"] = Canary;
                entry.Value["lastFailure"] = new JsonObject { ["taskDefinition"] = "idp-team-demo-web-a:1", ["reason"] = Canary };
            }

            services["idp-team-data-other"] = new JsonObject { ["taskDefinition"] = Canary, ["state"] = "ready" };
        }

        // Every free text a controller writes, with the kinds of secret one can
        // hold, on conditions that are True and then on ones that are False.
        cluster.Service["metadata"]!["annotations"] = new JsonObject { ["note"] = Canary };
        cluster.Service["status"]!["extra"] = Canary;
        cluster.Service["status"]!["binding"] = new JsonObject { ["state"] = "Pending", ["reason"] = Canary };
        cluster.Application["status"]!["summary"] = Canary;
        foreach (var failing in new[] { false, true })
        {
            foreach (var c in cluster.Service["status"]!["conditions"]!.AsArray().Concat(runtime["status"]!["conditions"]!.AsArray()))
            {
                c!["message"] = $"Invalid value: \"{Canary}\" password={Canary}";
                if (failing)
                {
                    c["status"] = "False";
                    c["reason"] = Canary;
                }
            }

            cluster.Application["status"]!["operationState"] = new JsonObject { ["phase"] = failing ? "Failed" : "Succeeded", ["message"] = Canary };
            await AssertCleanAsync(cluster);
        }

        Assert.DoesNotContain(cluster.Calls, c => c.Path.Contains("secrets", StringComparison.OrdinalIgnoreCase));
    }

    private static async Task AssertCleanAsync(FakeCluster cluster)
    {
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
    }

    [Theory]
    [InlineData("https://web-a.team-demo.apps.jordandesigns.io", true)]
    [InlineData("https://idp-team-data-web-a-abcdefghij-ue.a.run.app", true)]
    [InlineData("https://web-a-123456789012.us-east1.run.app", false)]
    [InlineData("https://acct123456789012x.example.com", false)]
    [InlineData("https://my-project-77.example.com", false)]
    [InlineData("https://00000000-0000-0000-0000-000000000000.example.com", false)]
    [InlineData("http://web-a.example.com", false)]
    [InlineData("https://10.0.0.1/", false)]
    [InlineData("https://[fd00:ec2::254]/", false)]
    [InlineData("https://user:pass@example.com/", false)]
    [InlineData("https://example.com/?key=x", false)]
    public void A_url_is_whole_or_absent(string url, bool answered) =>
        Assert.Equal(answered ? url : null, new Safe(["my-project-77"]).Link(url));

    [Theory]
    [InlineData("idp-team-demo-web-a:2", true)]
    [InlineData("idp-team-ops-web-a--0000002", true)]
    [InlineData("arn:aws:ecs:us-east-1:ACCOUNT_ID:task-definition/x:2", false)]
    [InlineData("x123456789012", false)]
    [InlineData("AKIAIOSFODNN7EXAMPLE", false)]
    [InlineData("a b", false)]
    public void A_revision_is_a_plain_name_or_absent(string value, bool answered) =>
        Assert.Equal(answered ? value : null, new Safe([]).Revision(value));

    [Fact]
    public void An_owner_outside_the_claims_own_pattern_is_not_answered()
    {
        Assert.Equal("jordann6", new Safe([]).Owner("jordann6"));
        Assert.Equal("unknown", new Safe([]).Owner("password=x"));
    }

    [Fact]
    public void Every_message_fits_the_contract() =>
        Assert.All(Texts.Reasons, r => Assert.True(Texts.Of(r).Length <= 512));
}
