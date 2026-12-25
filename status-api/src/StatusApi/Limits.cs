using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using System.Threading.RateLimiting;

namespace StatusApi;

// Two gates, so a flood never fills the memory. The first is before the
// TokenReview and is passed by anyone with a well formed token. A token that
// passed a review in the last minutes has a lane of its own there, which a
// forged one cannot enter. Every other token shares a fixed number of lanes.
// Every request is still reviewed. The second covers the reads, which are what
// costs memory, and is split by the verified team.
internal sealed class Limits : IDisposable
{
    public const int MaxServices = 50;
    public const int PageSize = 10;
    public const int MaxConnections = 256;
    public const int Lanes = 64;

    public TimeSpan Deadline { get; init; } = TimeSpan.FromSeconds(15);

    // Keyed by lane number, so nothing a stranger sent is kept here. Every
    // connection fits in the queue, so a stranger can make others wait and
    // cannot get them refused, not even by sharing their lane.
    public PartitionedRateLimiter<int> Reviews { get; init; } = Create<int>(perKey: 2, perKeyQueue: MaxConnections, total: 8, totalQueue: MaxConnections);

    public PartitionedRateLimiter<string> KnownReviews { get; init; } = Create<string>(perKey: 2, perKeyQueue: 6, total: 8, totalQueue: 24);

    public PartitionedRateLimiter<string> Reads { get; init; } = Create<string>(perKey: 2, perKeyQueue: 6, total: 4, totalQueue: 12);

    private const int MaxKnown = 256;
    private static readonly TimeSpan KnownFor = TimeSpan.FromMinutes(5);
    private readonly ConcurrentDictionary<string, DateTimeOffset> _known = new(StringComparer.Ordinal);

    public ValueTask<RateLimitLease> ReviewAsync(string token, string claimed, DateTimeOffset now, CancellationToken ct) =>
        _known.TryGetValue(Hash(token), out var until) && until > now
            ? KnownReviews.AcquireAsync(claimed, 1, ct)
            : Reviews.AcquireAsync(Lane(token), 1, ct);

    // From the whole token and not from the name in it, because anyone can
    // write a real account's name in a forged one, and nobody can choose the
    // lane of a token they do not have.
    public static int Lane(string token) => SHA256.HashData(Encoding.UTF8.GetBytes(token))[0] % Lanes;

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

    public static PartitionedRateLimiter<T> Create<T>(int perKey, int perKeyQueue, int total, int totalQueue)
        where T : notnull
    {
        static PartitionedRateLimiter<T> Limiter<TKey>(Func<T, TKey> key, int permits, int queue)
            where TKey : notnull =>
            PartitionedRateLimiter.Create<T, TKey>(k => RateLimitPartition.GetConcurrencyLimiter(key(k),
                _ => new ConcurrencyLimiterOptions { PermitLimit = permits, QueueLimit = queue }));
        return PartitionedRateLimiter.CreateChained(Limiter(k => k, perKey, perKeyQueue), Limiter(_ => 0, total, totalQueue));
    }

    public void Dispose()
    {
        Reviews.Dispose();
        KnownReviews.Dispose();
        Reads.Dispose();
    }
}
