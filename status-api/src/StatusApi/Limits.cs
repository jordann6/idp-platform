using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using System.Threading.RateLimiting;

namespace StatusApi;

// Two gates, so a flood is refused with 429 and never held in memory. The
// first is before the TokenReview and is passed by anyone with a well formed
// token. It is split by the account the token claims to be, and a token that
// passed a review in the last minutes has a lane of its own, which a forged
// one cannot enter. Every request is still reviewed. The second covers the reads, which
// are what costs memory, and is split by the verified team.
internal sealed class Limits : IDisposable
{
    public const int MaxServices = 50;
    public const int PageSize = 10;

    public TimeSpan Deadline { get; init; } = TimeSpan.FromSeconds(15);

    public PartitionedRateLimiter<string> Reviews { get; init; } = Create(perKey: 2, perKeyQueue: 6, total: 8, totalQueue: 24);

    public PartitionedRateLimiter<string> KnownReviews { get; init; } = Create(perKey: 2, perKeyQueue: 6, total: 8, totalQueue: 24);

    public PartitionedRateLimiter<string> Reads { get; init; } = Create(perKey: 2, perKeyQueue: 6, total: 4, totalQueue: 12);

    private const int MaxKnown = 256;
    private static readonly TimeSpan KnownFor = TimeSpan.FromMinutes(5);
    private readonly ConcurrentDictionary<string, DateTimeOffset> _known = new(StringComparer.Ordinal);

    public ValueTask<RateLimitLease> ReviewAsync(string token, string claimed, DateTimeOffset now, CancellationToken ct) =>
        _known.TryGetValue(Hash(token), out var until) && until > now
            ? KnownReviews.AcquireAsync(claimed, 1, ct)
            : Reviews.AcquireAsync(claimed, 1, ct);

    // Remembers a hash and only for choosing the lane, never as a login.
    public void Passed(string token, DateTimeOffset now)
    {
        if (_known.Count >= MaxKnown)
        {
            foreach (var old in _known.Where(k => k.Value <= now))
            {
                _known.TryRemove(old);
            }
        }

        if (_known.Count < MaxKnown)
        {
            _known[Hash(token)] = now + KnownFor;
        }
    }

    private static string Hash(string token) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(token)));

    public static PartitionedRateLimiter<string> Create(int perKey, int perKeyQueue, int total, int totalQueue)
    {
        static PartitionedRateLimiter<string> Limiter(Func<string, string> key, int permits, int queue) =>
            PartitionedRateLimiter.Create<string, string>(k => RateLimitPartition.GetConcurrencyLimiter(key(k),
                _ => new ConcurrencyLimiterOptions { PermitLimit = permits, QueueLimit = queue }));
        return PartitionedRateLimiter.CreateChained(Limiter(k => k, perKey, perKeyQueue), Limiter(_ => "", total, totalQueue));
    }

    public void Dispose()
    {
        Reviews.Dispose();
        KnownReviews.Dispose();
        Reads.Dispose();
    }
}
