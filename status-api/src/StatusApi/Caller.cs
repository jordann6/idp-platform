using System.Buffers.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace StatusApi;

// Who is asking. The team is the namespace of a verified status-caller
// ServiceAccount token and comes from nowhere else (ADR-0031).
internal static partial class Caller
{
    public const string Audience = "status.platform.jordandesigns.io";

    private const int MaxToken = 8 * 1024;

    // 401 without a valid token, 403 for a valid one that is not this team's,
    // 429 when too many are asking. All before anything in the cluster is read
    // for the caller, and the whole request ends at one deadline.
    public static async ValueTask<object?> RequireTeamAsync(EndpointFilterInvocationContext context, EndpointFilterDelegate next)
    {
        var http = context.HttpContext;
        http.Response.Headers.CacheControl = "no-store";
        var limits = http.RequestServices.GetRequiredService<Limits>();
        var client = http.RequestAborted;
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(client);
        deadline.CancelAfter(limits.Deadline);
        // The handlers take their token from here.
        http.RequestAborted = deadline.Token;
        try
        {
            return await AuthorizeAsync(context, next, limits);
        }
        catch (OperationCanceledException) when (!client.IsCancellationRequested)
        {
            return Answer(StatusCodes.Status503ServiceUnavailable, "the answer took too long");
        }
        finally
        {
            http.RequestAborted = client;
        }
    }

    private static async ValueTask<object?> AuthorizeAsync(EndpointFilterInvocationContext context, EndpointFilterDelegate next, Limits limits)
    {
        var http = context.HttpContext;
        var ct = http.RequestAborted;
        var now = http.RequestServices.GetRequiredService<TimeProvider>().GetUtcNow();
        var header = http.Request.Headers.Authorization;
        if (header.Count != 1 || header[0] is not { } value || !value.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase)
            || value[7..].Trim() is not { Length: > 0 and <= MaxToken } token
            || ClaimedSubject(token, now) is not { } claimed)
        {
            return Unauthorized(http);
        }

        JsonNode? review;
        using (var permit = await limits.ReviewAsync(token, claimed, now, ct))
        {
            if (!permit.IsAcquired)
            {
                return Busy(http);
            }

            review = await http.RequestServices.GetRequiredService<Cluster>().ReviewTokenAsync(token, Audience, ct);
        }

        if (review is null)
        {
            return Answer(StatusCodes.Status503ServiceUnavailable, "the token could not be verified");
        }

        // An API server that ignores audiences returns none, so the audience
        // has to come back.
        if (!review["authenticated"].True() || review["audiences"].Items().All(a => a.Text() != Audience))
        {
            return Unauthorized(http);
        }

        var user = StatusCaller().Match(review.At("user", "username").Text() ?? "");
        if (!user.Success || !string.Equals(user.Groups[1].Value, http.GetRouteValue("team") as string, StringComparison.Ordinal))
        {
            return Answer(StatusCodes.Status403Forbidden, "this token does not belong to that team");
        }

        limits.Passed(token, now);
        using var read = await limits.Reads.AcquireAsync(user.Groups[1].Value, 1, ct);
        return read.IsAcquired ? await next(context) : Busy(http);
    }

    // The account the token says it is, unverified. It only turns away what
    // the TokenReview would refuse anyway and, for a token that passed one,
    // picks a share of the first gate.
    // It never decides who the caller is.
    private static string? ClaimedSubject(string token, DateTimeOffset now)
    {
        var parts = token.Split('.');
        if (parts.Length != 3 || !Base64Url.IsValid(parts[1]))
        {
            return null;
        }

        try
        {
            var claims = JsonNode.Parse(Base64Url.DecodeFromChars(parts[1]));
            return claims.At("aud").Items().Any(a => a.Text() == Audience)
                && claims.At("exp").Number() is { } exp && exp > now.ToUnixTimeSeconds()
                ? claims.At("sub").Text()
                : null;
        }
        // The last two are how a name given twice and a half surrogate show,
        // and only once the value is read.
        catch (Exception e) when (e is JsonException or ArgumentException or InvalidOperationException)
        {
            return null;
        }
    }

    public static IResult Answer(int status, string error) => Results.Json(new Problem(error), statusCode: status);

    private static IResult Unauthorized(HttpContext http)
    {
        http.Response.Headers.WWWAuthenticate = "Bearer";
        return Answer(StatusCodes.Status401Unauthorized, "a valid team token is required");
    }

    private static IResult Busy(HttpContext http)
    {
        http.Response.Headers.RetryAfter = "1";
        return Answer(StatusCodes.Status429TooManyRequests, "too many requests, try again shortly");
    }

    [GeneratedRegex(@"\Asystem:serviceaccount:(team-[a-z0-9]([a-z0-9-]*[a-z0-9])?):status-caller\z")]
    private static partial Regex StatusCaller();
}
