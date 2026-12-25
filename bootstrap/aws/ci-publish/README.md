# bootstrap/aws/ci-publish

Two IAM roles. The first, idp-ci-publish, is the one that GitHub Actions assumes through OIDC to push scaffolded services' images to ECR Public (ADR-0024). Standing cost is zero.

- Trust: audience sts.amazonaws.com and GitHub's immutable subject `repo:idp-platform-apps@337025991/*:ref:refs/heads/main`, so only main in that organization, matched by its numeric ID, can publish.
- Permissions: GetAuthorizationToken and GetServiceBearerToken (not narrowed by service name, which ECR Public's login does not present; the boundary makes a token for any other service useless), and on `repository/idp-platform-apps/*` create (with Project=idp-platform and a team-* Team tag, or exactly platform for the platform's reference app, no other keys), tag on the same terms, push, and describe. No delete, no repository policy changes, nothing outside the prefix.
- Boundary: idp-ci-publish-boundary allows only ECR Public and the bearer token in us-east-1, and denies deletes, untagging, and repository policy changes outright.

The second, idp-ci-pull, lets this repository's own checks sign in to ECR Public, because anonymous downloads hit a shared data limit (ADR-0025).

- Trust: audience sts.amazonaws.com and exactly two subjects, this repository's pull requests and its main branch, by owner and repository ID.
- Permissions: GetAuthorizationToken and GetServiceBearerToken in us-east-1, nothing else. Code in a pull request can use this role, so it must never get another permission.
- After apply, set it as a repository variable: `terraform output -raw pull_role_arn | gh variable set IDP_CI_PULL_ROLE_ARN -R jordann6/idp-platform`. Without the variable the checks download anonymously.

Dependency outside this repository: the IAM OIDC provider for token.actions.githubusercontent.com was created elsewhere and is shared with other roles in the account. This root reads it with a data source and never manages it. If it is deleted, publishing fails at AssumeRoleWithWebIdentity until it is recreated with audience sts.amazonaws.com.

After apply, `make ci-publish` in bootstrap/k3s sets the role ARN as the organization Actions variable IDP_CI_PUBLISH_ROLE_ARN (needs the admin:org gh scope for that one command). The ARN carries the account ID and is never committed.
