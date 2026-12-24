using System.Text.Json.Nodes;

namespace StatusApi.Tests;

// The claim says Released and is reconciled throughout. What is changed is
// only what the provider reports about its own resource.
public sealed class AppliedTests
{
    private static async Task<string> ReleaseAsync(FakeCluster cluster)
    {
        var release = (await cluster.StatusAsync())["release"]!;
        return $"{release["state"]} {release["confirmation"]}";
    }

    private static async Task<string> HealthAsync(FakeCluster cluster) => (await cluster.StatusAsync())["signals"]!["health"]!["state"]!.GetValue<string>();

    private static JsonObject Wanted(JsonNode resource) => resource["spec"]!["forProvider"]!.AsObject();

    private static JsonObject Got(JsonNode resource) => resource["status"]!["atProvider"]!.AsObject();

    // A dotted path, where a number is an index.
    private static (JsonNode Parent, string Key) Find(JsonNode root, string path)
    {
        var keys = path.Split('.');
        foreach (var key in keys[..^1])
        {
            root = int.TryParse(key, out var i) ? root[i]! : root[key]!;
        }

        return (root, keys[^1]);
    }

    private static void Set(JsonNode root, string path, string json)
    {
        var (parent, key) = Find(root, path);
        parent[key] = JsonNode.Parse(json);
    }

    private static void Remove(JsonNode root, string path)
    {
        var (parent, key) = Find(root, path);
        Assert.True(parent.AsObject().Remove(key), path);
    }

    private static void SetCondition(JsonNode resource, string type, string status, int? generation = null)
    {
        var all = resource["status"]!["conditions"]!.AsArray();
        if (all.FirstOrDefault(c => c!["type"]!.GetValue<string>() == type) is { } old)
        {
            all.Remove(old);
        }

        var condition = new JsonObject { ["type"] = type, ["status"] = status, ["reason"] = "x" };
        if (generation is not null)
        {
            condition["observedGeneration"] = generation;
        }

        all.Add(condition);
    }

    // The new spec beside Cloud Run's old state, which is what every change
    // looks like until the provider applied it, and for as long as Cloud Run
    // refuses it.
    [Theory]
    [InlineData("template.containers.0.startupProbe.httpGet.path", "\"/broken\"")]
    [InlineData("ingress", "\"INGRESS_TRAFFIC_INTERNAL_ONLY\"")]
    [InlineData("template.scaling.maxInstanceCount", "3")]
    [InlineData("template.containers.0.ports.containerPort", "9090")]
    [InlineData("template.containers.0.resources.limits.cpu", "\"2\"")]
    [InlineData("template.containers.0.resources.limits.memory", "\"2Gi\"")]
    [InlineData("template.serviceAccount", "\"idp-webservice-runtime@idp-platform-test.iam.gserviceaccount.com\"")]
    [InlineData("template.containers.0.env.0.value", "\"10.80.0.4\"")]
    [InlineData("template.containers.0.env.6.valueSource.secretKeyRef.version", "\"4\"")]
    public async Task Gcp_is_not_released_until_the_change_is_applied(string path, string value)
    {
        using var cluster = new FakeCluster("gcp-released");
        Assert.Equal("released ready", await ReleaseAsync(cluster));
        Set(Wanted(cluster.Runtime), path, value);
        Assert.Equal("rolling-out none", await ReleaseAsync(cluster));
        Assert.Equal("PreviousRevisionServing", (await cluster.StatusAsync())["signals"]!["health"]!["reason"]!.GetValue<string>());

        // Applied, it is released again.
        if (!path.Contains(".env.", StringComparison.Ordinal))
        {
            Set(Got(cluster.Runtime), path, value);
            Assert.Equal("released ready", await ReleaseAsync(cluster));
        }
    }

    [Fact]
    public async Task Gcp_without_its_database_is_not_released_while_the_revision_still_has_the_credentials()
    {
        using var cluster = new FakeCluster("gcp-released");
        var (wanted, got) = (Wanted(cluster.Runtime), Got(cluster.Runtime));
        cluster.Service["spec"]!.AsObject().Remove("databaseRef");
        Remove(wanted, "template.containers.0.env");
        Assert.Equal("rolling-out none", await ReleaseAsync(cluster));
        Remove(wanted, "template.vpcAccess");
        Set(wanted, "template.serviceAccount", "\"other@x\"");
        // One left over is enough to hold it, whichever it is.
        Remove(got, "template.containers.0.env");
        Set(got, "template.serviceAccount", "\"other@x\"");
        Assert.Equal("rolling-out none", await ReleaseAsync(cluster));
        Remove(got, "template.vpcAccess");
        Assert.Equal("released ready", await ReleaseAsync(cluster));
    }

    [Theory]
    [InlineData("ingress")]
    [InlineData("template.serviceAccount")]
    [InlineData("template.scaling")]
    [InlineData("template.scaling.maxInstanceCount")]
    [InlineData("template.vpcAccess")]
    [InlineData("template.containers")]
    [InlineData("template.containers.0.image")]
    [InlineData("template.containers.0.ports")]
    [InlineData("template.containers.0.resources")]
    [InlineData("template.containers.0.env")]
    [InlineData("template.containers.0.startupProbe")]
    [InlineData("template.containers.0.startupProbe.httpGet")]
    [InlineData("template.containers.0.startupProbe.httpGet.port")]
    [InlineData("latestCreatedRevision")]
    [InlineData("latestReadyRevision")]
    [InlineData("terminalCondition")]
    [InlineData("terminalCondition.0.state")]
    public async Task Gcp_is_not_released_when_the_provider_does_not_report_a_field(string path)
    {
        using var cluster = new FakeCluster("gcp-released");
        Remove(Got(cluster.Runtime), path);
        Assert.Equal("rolling-out none", await ReleaseAsync(cluster));
    }

    // Two missing names are equal, and still name no revision.
    [Fact]
    public async Task Gcp_is_not_released_without_any_revision()
    {
        using var cluster = new FakeCluster("gcp-released");
        Remove(Got(cluster.Runtime), "latestCreatedRevision");
        Remove(Got(cluster.Runtime), "latestReadyRevision");
        Assert.Equal("rolling-out none", await ReleaseAsync(cluster));
    }

    // What a settled service leaves out, or gives in another form.
    [Fact]
    public async Task Gcp_is_released_when_only_defaults_are_left_out()
    {
        using var cluster = new FakeCluster("gcp-released");
        var (wanted, got) = (Wanted(cluster.Runtime), Got(cluster.Runtime));
        Assert.Equal(0, wanted["template"]!["scaling"]!["minInstanceCount"]!.GetValue<int>());
        Assert.False(got["template"]!["scaling"]!.AsObject().ContainsKey("minInstanceCount"));
        Remove(got, "template.containers.0.startupProbe.httpGet.path");
        Remove(got, "reconciling");
        wanted["template"]!["containers"]![0]!["env"]!.AsArray().Add(new JsonObject { ["name"] = "EMPTY", ["value"] = "" });
        got["template"]!["containers"]![0]!["env"]!.AsArray().Insert(0, new JsonObject { ["name"] = "EMPTY" });
        Set(got, "template.vpcAccess.networkInterfaces.0.network", "\"projects/x/global/networks/idp-platform-us-east\"");
        Set(got, "labels", """{"goog-terraform-provisioned":"true"}""");
        Assert.Equal("released ready", await ReleaseAsync(cluster));

        // The default stands for / and for no other path.
        Set(wanted, "template.containers.0.startupProbe.httpGet.path", "\"/healthz\"");
        Assert.Equal("rolling-out none", await ReleaseAsync(cluster));
    }

    [Theory]
    [InlineData("CONDITION_PENDING")]
    [InlineData("CONDITION_RECONCILING")]
    [InlineData("CONDITION_FAILED")]
    [InlineData("STATE_UNSPECIFIED")]
    public async Task Gcp_is_released_only_on_a_succeeded_condition(string state)
    {
        using var cluster = new FakeCluster("gcp-released");
        Set(Got(cluster.Runtime), "terminalCondition.0.state", $"\"{state}\"");
        Assert.Equal("rolling-out none", await ReleaseAsync(cluster));
    }

    [Fact]
    public async Task Gcp_conditions_of_the_resource_itself_count()
    {
        using var cluster = new FakeCluster("gcp-released");
        var service = cluster.Runtime;
        SetCondition(service, "LastAsyncOperation", "False");
        Assert.Equal("rolling-out none", await ReleaseAsync(cluster));
        SetCondition(service, "LastAsyncOperation", "True");
        Assert.Equal("released ready", await ReleaseAsync(cluster));

        // The provider can read or write nothing, so what it shows can be old.
        SetCondition(service, "Synced", "False");
        Assert.Equal(("unknown none", "unknown"), (await ReleaseAsync(cluster), await HealthAsync(cluster)));

        service["metadata"]!["generation"] = 7;
        SetCondition(service, "Synced", "True", 6);
        Assert.Equal("rolling-out none", await ReleaseAsync(cluster));
        SetCondition(service, "Synced", "True", 7);
        Assert.Equal("released ready", await ReleaseAsync(cluster));

        service["metadata"]!["deletionTimestamp"] = "2026-12-24T11:59:00Z";
        Assert.Equal("rolling-out none", await ReleaseAsync(cluster));
        service["metadata"]!.AsObject().Remove("deletionTimestamp");
        service["status"]!.AsObject().Remove("conditions");
        Assert.Equal("rolling-out none", await ReleaseAsync(cluster));
    }

    // The task definition is the same before and after both of these, so ECS
    // and the checker say ready the whole time.
    [Theory]
    [InlineData("LBTargetGroup", "healthCheck.path", "\"/broken\"")]
    [InlineData("LBListenerRule", "listenerArn", "\"arn:aws:elasticloadbalancing:us-east-1:ACCOUNT_ID:listener/app/internal/1/2\"")]
    public async Task Aws_is_not_released_until_the_load_balancer_change_is_applied(string kind, string path, string value)
    {
        using var cluster = new FakeCluster("aws-released");
        cluster.UseAwsReading("ready-2");
        Assert.Equal("released ready", await ReleaseAsync(cluster));
        var resource = cluster.Managed(kind);
        Set(Wanted(resource), path, value);
        Assert.Equal(("rolling-out none", "ok"), (await ReleaseAsync(cluster), await HealthAsync(cluster)));
        Set(Got(resource), path, value);
        Assert.Equal("released ready", await ReleaseAsync(cluster));

        Remove(Got(resource), path);
        Assert.Equal("rolling-out none", await ReleaseAsync(cluster));
        Set(Got(resource), path, value);

        // A listener cannot be changed in place, so the provider refuses it.
        SetCondition(resource, "Synced", "False");
        Assert.Equal("unknown none", await ReleaseAsync(cluster));
        SetCondition(resource, "Synced", "True");
        cluster.Refuse($"/{kind.ToLowerInvariant()}s/");
        Assert.Equal("RuntimeUnreadable", (await cluster.StatusAsync())["release"]!["reason"]!.GetValue<string>());
    }

    [Theory]
    [InlineData("LBTargetGroup")]
    [InlineData("LBListenerRule")]
    public async Task Aws_is_not_released_without_its_route(string kind)
    {
        using var cluster = new FakeCluster("aws-released");
        cluster.UseAwsReading("ready-2");
        var refs = cluster.Service["spec"]!["crossplane"]!["resourceRefs"]!.AsArray();
        refs.Remove(refs.Single(r => r!["kind"]!.GetValue<string>() == kind));
        Assert.Equal("rolling-out none", await ReleaseAsync(cluster));
    }
}
