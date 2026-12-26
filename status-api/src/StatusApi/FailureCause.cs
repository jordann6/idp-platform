using System.Text.Json.Nodes;

namespace StatusApi;

// Which fixed reason explains a failed release. The claim's ReleaseReady
// message holds a provider's own words, which can name an account, a project or
// a resource. They are only searched for known phrases and never copied, so
// nothing from them can reach an answer.
internal static class FailureCause
{
    // The Azure Composition's own opening words for a first create that nothing
    // retries. It counts only at the start, ahead of the provider's text.
    private const string AzureStuck = "Azure did not provision this service, and it does not recover by itself.";

    // Phrases of Cloud Run, ECS, Azure and the Compositions. The first match wins.
    private static readonly (string Phrase, string Reason)[] Causes =
    [
        ("failed the configured startup probe", "HealthCheckFailed"),
        ("unable to fetch secret", "SecretUnreadable"),
        ("circuit breaker", "TasksDidNotStart"),
        ("was not ready within", "NotReadyInTime"),
        ("did not complete its deployment", "NotReadyInTime"),
        ("Operation expired", "NotReadyInTime"),
        ("timeout while waiting for state", "NotReadyInTime"),
    ];

    public static string Of(JsonNode service)
    {
        var condition = service.Condition("ReleaseReady");
        if (condition?["status"].Text() != "False" || condition["reason"].Text() != "RolloutFailed"
            || condition["message"].Text() is not { } message)
        {
            return "RolloutFailed";
        }

        if (message.StartsWith(AzureStuck, StringComparison.Ordinal))
        {
            return "ProvisioningStuck";
        }

        return Causes.FirstOrDefault(c => message.Contains(c.Phrase, StringComparison.OrdinalIgnoreCase)).Reason ?? "RolloutFailed";
    }
}
