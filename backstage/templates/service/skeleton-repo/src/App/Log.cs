namespace App;

// Source-generated log calls: no boxing, and no work when the level is off.
internal static partial class Log
{
    [LoggerMessage(Level = LogLevel.Information, Message = "Applied migration {Version}")]
    public static partial void MigrationApplied(ILogger logger, string version);

    [LoggerMessage(Level = LogLevel.Error, Message = "Migration failed: {Reason}; retrying in {Delay}")]
    public static partial void MigrationFailed(ILogger logger, string reason, TimeSpan delay);
}
