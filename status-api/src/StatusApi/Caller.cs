using System.Text.RegularExpressions;

namespace StatusApi;

// Who is asking. The team is the namespace of a verified status-caller
// ServiceAccount token and comes from nowhere else (ADR-0031).
internal static partial class Caller
{
    public const string Audience = "status.platform.jordandesigns.io";

    private const string TeamKey = "team";

    // 401 without a valid token, 403 for a valid one that is not this team's,
    // both before anything in the cluster is read.
    public static async ValueTask<object?> RequireTeamAsync(EndpointFilterInvocationContext context, EndpointFilterDelegate next)
    {
        var http = context.HttpContext;
        http.Response.Headers.CacheControl = "no-store";
        var header = http.Request.Headers.Authorization;
        if (header.Count != 1 || header[0] is not { } value || !value.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase)
            || value[7..].Trim() is not { Length: > 0 } token)
        {
            return Unauthorized(http);
        }

        var cluster = http.RequestServices.GetRequiredService<Cluster>();
        var review = await cluster.ReviewTokenAsync(token, Audience, http.RequestAborted);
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
        if (!user.Success || !string.Equals(user.Groups[1].Value, http.GetRouteValue(TeamKey) as string, StringComparison.Ordinal))
        {
            return Answer(StatusCodes.Status403Forbidden, "this token does not belong to that team");
        }

        return await next(context);
    }

    public static IResult Answer(int status, string error) => Results.Json(new Problem(error), statusCode: status);

    private static IResult Unauthorized(HttpContext http)
    {
        http.Response.Headers.WWWAuthenticate = "Bearer";
        return Answer(StatusCodes.Status401Unauthorized, "a valid team token is required");
    }

    [GeneratedRegex(@"\Asystem:serviceaccount:(team-[a-z0-9]([a-z0-9-]*[a-z0-9])?):status-caller\z")]
    private static partial Regex StatusCaller();
}
