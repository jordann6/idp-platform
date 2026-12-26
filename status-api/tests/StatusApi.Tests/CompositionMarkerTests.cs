using Xunit;

namespace StatusApi.Tests;

public class CompositionMarkerTests
{
    // The API knows these two failures by the words the Azure Composition opens
    // its message with. If one side is reworded, the other has to follow.
    [Fact]
    public void The_azure_composition_still_opens_its_messages_with_the_words_the_api_looks_for()
    {
        var composition = File.ReadAllText(Path.Combine(Root(), "crossplane", "compositions", "xwebservice-azure.yaml"));
        foreach (var marker in new[] { FailureCause.AzureStuck, FailureCause.AzureUnreadable })
        {
            Assert.Contains($"printf \"{marker}", composition);
        }
    }

    private static string Root()
    {
        var folder = new DirectoryInfo(AppContext.BaseDirectory);
        while (folder is not null && !Directory.Exists(Path.Combine(folder.FullName, "crossplane", "compositions")))
        {
            folder = folder.Parent;
        }

        return folder?.FullName ?? throw new DirectoryNotFoundException("the repository root was not found");
    }
}
