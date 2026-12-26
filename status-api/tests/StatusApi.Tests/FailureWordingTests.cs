using System.Text.Json.Nodes;

namespace StatusApi.Tests;

// What the page says when a release failed or is still going, from the live
// session of 2026-12-26.
public sealed class FailureWordingTests
{
    private const string Generic = "The new release did not become ready. Deploy another digest to recover.";
    private const string Ending = "Read the service's logs first. A failed database migration, a wrong health path and a wrong port all look like this. Then deploy a digest that works, or correct the path or port in the claim.";
    private const string HealthCheck = "The new release did not pass its startup health check. " + Ending;
    private const string Tasks = "The new release's tasks did not start and stay healthy. " + Ending;
    private const string TooSlow = "The new release was not ready within the time limit. " + Ending;
    private const string Secret = "The runtime could not read a secret that the new release needs. Ask the platform team to check that access. The platform may retry by itself.";
    private const string Unreadable = "Azure does not let the platform read this service, so nothing is retried and another digest does not arrive. An earlier release may still serve. Do not delete anything, ask the platform team.";
    private const string UnreadableMarker = "Azure does not let the provider read this service, so nothing is retried and another digest does not arrive. An earlier release may still serve. Do not delete the app, ask the platform team. Azure: ";
    private const string Stuck = "Azure did not provision this service, and it does not recover by itself. Another digest does not help. Ask the platform team, who can follow docs/runbooks/webservice.md.";
    private const string StuckMarker = "Azure did not provision this service, and it does not recover by itself. Another digest does not help, see docs/runbooks/webservice.md. Azure: ";

    private static string At(JsonNode s, params string[] path)
    {
        JsonNode? node = s;
        foreach (var key in path)
        {
            node = node![key];
        }

        return node!.ToString();
    }

    private static (string State, string Message) Signal(JsonNode s, string name) =>
        (At(s, "signals", name, "state"), At(s, "signals", name, "message"));

    private static void Bind(FakeCluster cluster, string state)
    {
        cluster.Service["spec"]!["databaseRef"] = new JsonObject { ["name"] = "orders" };
        cluster.Service["status"]!["binding"] = new JsonObject { ["database"] = "orders", ["state"] = state };
    }

    [Theory]
    [InlineData("gcp-failed")]
    [InlineData("aws-failed")]
    [InlineData("azure-never-ready")]
    public async Task A_failed_release_claims_no_progress_and_no_healthy_database(string recording)
    {
        using var cluster = new FakeCluster(recording);
        Bind(cluster, "Pending");
        var s = await cluster.StatusAsync();
        Assert.Equal("failed", At(s, "release", "state"));
        Assert.Equal(("unknown", "The release failed, and the platform does not count this service as ready. Whether anything else is wrong is not known from this."),
            Signal(s, "infrastructure"));
        Assert.Equal(("unknown", "The release failed, so nothing confirms that the running service uses its database's current credentials. This is not a check of the database itself."),
            Signal(s, "database"));
    }

    [Theory]
    [InlineData("gcp-rolling")]
    [InlineData("aws-rolling")]
    [InlineData("azure-rolling")]
    public async Task A_rollout_does_not_say_the_credentials_are_old(string recording)
    {
        using var cluster = new FakeCluster(recording);
        Bind(cluster, "Pending");
        var s = await cluster.StatusAsync();
        Assert.Equal("rolling-out", At(s, "release", "state"));
        Assert.Equal(("progressing", "Not confirmed yet that the running service uses its database's current credentials. A rollout or a credential change may still be in progress, or the database is not ready yet. This is not a check of the database itself."),
            Signal(s, "database"));
        Assert.Equal("progressing", At(s, "signals", "infrastructure", "state"));
    }

    // A rotation that is still going shows even when the release reads released.
    [Fact]
    public async Task A_pending_binding_on_a_released_service_is_still_shown()
    {
        using var cluster = new FakeCluster("gcp-released");
        Bind(cluster, "Pending");
        var s = await cluster.StatusAsync();
        Assert.Equal("released", At(s, "release", "state"));
        Assert.Equal("progressing", At(s, "signals", "database", "state"));
    }

    [Fact]
    public async Task A_pending_binding_with_no_reading_of_the_release_is_unknown()
    {
        using var cluster = new FakeCluster("azure-stale");
        Bind(cluster, "Pending");
        var s = await cluster.StatusAsync();
        Assert.Equal("unknown", At(s, "release", "state"));
        Assert.Equal(("unknown", "Nothing confirms right now which database credentials the running service uses. This is not a check of the database itself."),
            Signal(s, "database"));
    }

    [Theory]
    [InlineData("gcp-failed", HealthCheck)]
    [InlineData("aws-failed", Tasks)]
    [InlineData("aws-first-failed", Tasks)]
    [InlineData("aws-rolled-back", Tasks)]
    [InlineData("azure-failed", TooSlow)]
    [InlineData("azure-never-ready", TooSlow)]
    [InlineData("azure-update-failed", Generic)]
    public async Task A_recorded_failure_says_why_in_a_fixed_text(string recording, string message)
    {
        using var cluster = new FakeCluster(recording);
        Assert.Equal(message, At(await cluster.StatusAsync(), "release", "message"));
    }

    // Identifiers of every kind a provider's message can hold. GUIDs and ARN
    // accounts are placeholders, which is all the repository's hooks allow.
    private static readonly string[] Identifiers =
    [
        "918273645546", "00000000-0000-0000-0000-000000000000", "secret-project-4417", "tenant-00000000-0000-0000-0000-000000000000",
        "arn:aws:ecs:us-east-1:ACCOUNT_ID:service/a/b", "10.20.30.40", "/subscriptions/hidden-sub/resourceGroups/rg-hidden",
        "projects/secret-project-4417/locations/us-east1", "fd00:ec2::254",
    ];

    public static TheoryData<string, string> Causes => new()
    {
        { "failed the configured startup probe checks", HealthCheck },
        { "unable to fetch secret db-password", Secret },
        { "ECS Deployment Circuit Breaker was triggered", Tasks },
        { "was not ready within 10 minutes", TooSlow },
        { "did not complete its deployment within 20 minutes", TooSlow },
        { "Operation expired.", TooSlow },
        { "timeout while waiting for state to become 'tfSTABLE'", TooSlow },
        { "something nobody has seen", Generic },
    };

    [Theory]
    [MemberData(nameof(Causes))]
    public async Task No_identifier_in_the_claims_message_is_answered(string cause, string expected)
    {
        using var cluster = new FakeCluster("gcp-failed");
        foreach (var id in Identifiers)
        {
            foreach (var (marker, fixedText) in new[] { ("", expected), (StuckMarker, Stuck), (UnreadableMarker, Unreadable) })
            {
                cluster.Condition("ReleaseReady")["message"] = $"{marker}{id} {cause} {id}";
                var (_, list) = await cluster.GetAsync("/v1/teams/team-data/services", Ask.Token("team-data"));
                var s = await cluster.StatusAsync();
                Assert.Equal(fixedText, At(s, "release", "message"));
                Assert.All(Identifiers, i => Assert.DoesNotContain(i, list + s.ToJsonString(), StringComparison.OrdinalIgnoreCase));
            }
        }
    }

    [Fact]
    public async Task A_stuck_first_create_does_not_advise_another_digest()
    {
        using var cluster = new FakeCluster("azure-never-ready");
        cluster.Condition("ReleaseReady")["message"] = StuckMarker + "The image was refused: TOOMANYREQUESTS";
        var s = await cluster.StatusAsync();
        Assert.Equal(("failed", Stuck), (At(s, "release", "state"), At(s, "release", "message")));

        // The marker counts only as the composition's own opening words.
        cluster.Condition("ReleaseReady")["message"] = "the update failed. Provider: " + StuckMarker;
        Assert.Equal(Generic, At(await cluster.StatusAsync(), "release", "message"));
    }

    [Fact]
    public async Task An_app_azure_will_not_let_the_provider_read_is_not_to_be_deleted()
    {
        using var cluster = new FakeCluster("azure-never-ready");
        cluster.Condition("ReleaseReady")["message"] = UnreadableMarker + "Operation expired";
        var s = await cluster.StatusAsync();
        Assert.Equal(("failed", "ProviderCannotRead", Unreadable), (At(s, "release", "state"), At(s, "release", "reason"), At(s, "release", "message")));

        cluster.Condition("ReleaseReady")["message"] = "the update failed. Provider: " + UnreadableMarker;
        Assert.Equal(Generic, At(await cluster.StatusAsync(), "release", "message"));
    }

    // One message can name what happened and also that time ran out.
    [Theory]
    [InlineData("The image was refused: x. Operation expired.", Generic)]
    [InlineData("Operation expired. The image was refused: x", Generic)]
    [InlineData("The image was refused: unable to fetch secret", Generic)]
    [InlineData("Operation expired. unable to fetch secret db-password", Secret)]
    [InlineData("circuit breaker: unable to fetch secret db-password", Secret)]
    [InlineData("failed the configured startup probe checks, unable to fetch secret", Secret)]
    [InlineData("Operation expired. failed the configured startup probe checks", HealthCheck)]
    [InlineData("circuit breaker: failed the configured startup probe checks", HealthCheck)]
    [InlineData("was not ready within 10 minutes, circuit breaker", Tasks)]
    public async Task The_cause_wins_over_the_symptom(string message, string expected)
    {
        using var cluster = new FakeCluster("gcp-failed");
        cluster.Condition("ReleaseReady")["message"] = message;
        Assert.Equal(expected, At(await cluster.StatusAsync(), "release", "message"));
    }

    // The runtime reads failed while the claim still says something else.
    [Theory]
    [InlineData("False", "RollingOut")]
    [InlineData("True", "RolloutFailed")]
    public async Task Only_a_claim_that_says_RolloutFailed_is_searched(string status, string reason)
    {
        using var cluster = new FakeCluster("aws-released");
        cluster.UseAwsReading("failed-2");
        var condition = cluster.Condition("ReleaseReady");
        condition["status"] = status;
        condition["reason"] = reason;
        condition["message"] = "ECS deployment circuit breaker: tasks failed to start.";
        var s = await cluster.StatusAsync();
        Assert.Equal(("failed", Generic), (At(s, "release", "state"), At(s, "release", "message")));
    }

    // Only the claim's own failure explains one.
    [Fact]
    public async Task A_message_from_another_reason_explains_nothing()
    {
        using var cluster = new FakeCluster("aws-released");
        cluster.UseAwsReading("failed-2");
        cluster.Condition("ReleaseReady")["message"] = "ECS completed its deployment; circuit breaker";
        var s = await cluster.StatusAsync();
        Assert.Equal(("failed", Generic), (At(s, "release", "state"), At(s, "release", "message")));
    }
}
