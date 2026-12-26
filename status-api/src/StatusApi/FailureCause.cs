using System.Text.Json.Nodes;

namespace StatusApi;

// Which fixed reason explains a failed release. The claim's ReleaseReady
// message holds a provider's own words, which can name an account, a project or
// a resource. They are only searched for known phrases and never copied, so
// nothing from them can reach an answer.
internal static class FailureCause
{
    // The Azure Composition's own opening words for the two states that nothing
    // retries. Each counts only at the start, ahead of the provider's text.
    internal const string AzureStuck = "Azure did not provision this service, and it does not recover by itself.";

    internal const string AzureUnreadable = "Azure does not let the provider read this service, so nothing is retried and another digest does not arrive.";

    // Phrases of Cloud Run, ECS, Azure and the Compositions. The order is the
    // precedence, because one message can hold several: what says why comes
    // before what only says that time ran out. A refused image has no text of
    // its own, so it stays RolloutFailed whatever follows it.
    private static readonly (string Phrase, string Reason)[] Causes =
    [
        ("The image was refused", "RolloutFailed"),
        ("unable to fetch secret", "SecretUnreadable"),
        ("failed the configured startup probe", "HealthCheckFailed"),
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

        if (message.StartsWith(AzureUnreadable, StringComparison.Ordinal))
        {
            return "ProviderCannotRead";
        }

        return Causes.FirstOrDefault(c => message.Contains(c.Phrase, StringComparison.OrdinalIgnoreCase)).Reason ?? "RolloutFailed";
    }
}
