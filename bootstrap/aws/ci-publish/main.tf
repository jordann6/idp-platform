data "aws_caller_identity" "current" {}

# ADR-0024: the GitHub Actions OIDC provider already exists in the account,
# created outside this repository and used by other roles. Read it, never
# create or adopt it; deleting it elsewhere breaks publishing (see README).
data "aws_iam_openid_connect_provider" "github" {
  url = "https://token.actions.githubusercontent.com"
}

locals {
  oidc_host = "token.actions.githubusercontent.com"

  # GitHub's immutable subject: repo:<org>@<org id>/<repo>@<repo id>:ref:<ref>.
  # Repository names and git refs cannot contain a colon, so the wildcard
  # cannot reach past the repository segment into the ref.
  subject = "repo:${var.github_org}@${var.github_org_id}/*:ref:${var.publish_ref}"

  # The platform repository itself, by owner and repository ID.
  platform_repo = "repo:${var.platform_repository}"

  repository_arn = "arn:aws:ecr-public::${data.aws_caller_identity.current.account_id}:repository/${var.github_org}/*"
}

data "aws_iam_policy_document" "trust" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [data.aws_iam_openid_connect_provider.github.arn]
    }

    condition {
      test     = "StringEquals"
      variable = "${local.oidc_host}:aud"
      values   = ["sts.amazonaws.com"]
    }

    condition {
      test     = "StringLike"
      variable = "${local.oidc_host}:sub"
      values   = [local.subject]
    }
  }
}

# Ceiling for the publish role: ECR Public and the bearer token it needs,
# nothing else, in us-east-1 only. Deleting images or repositories and
# changing repository policies are denied here as well as never granted, so
# a later widening of the identity policy still cannot remove an image.
#trivy:ignore:AWS-0345
data "aws_iam_policy_document" "boundary" {
  #checkov:skip=CKV_AWS_111:Permissions boundary, a ceiling that grants nothing; the identity policy scopes resources.
  #checkov:skip=CKV_AWS_109:Permissions boundary, a ceiling that grants nothing; the identity policy scopes resources.
  #checkov:skip=CKV_AWS_356:Permissions boundary, a ceiling that grants nothing; the identity policy scopes resources.
  statement {
    sid       = "PublishServices"
    actions   = ["ecr-public:*", "sts:GetServiceBearerToken"]
    resources = ["*"]
  }

  statement {
    sid    = "DenyDestructive"
    effect = "Deny"
    actions = [
      "ecr-public:BatchDeleteImage",
      "ecr-public:DeleteRepository",
      "ecr-public:DeleteRepositoryPolicy",
      "ecr-public:SetRepositoryPolicy",
      "ecr-public:UntagResource",
    ]
    resources = ["*"]
  }

  statement {
    sid       = "DenyOutsideRegion"
    effect    = "Deny"
    actions   = ["*"]
    resources = ["*"]

    condition {
      test     = "StringNotEquals"
      variable = "aws:RequestedRegion"
      values   = [var.region]
    }
  }
}

resource "aws_iam_policy" "boundary" {
  name        = "idp-ci-publish-boundary"
  description = "Permissions boundary for the idp-platform CI image publishing role."
  policy      = data.aws_iam_policy_document.boundary.json
}

resource "aws_iam_role" "publish" {
  name                 = "idp-ci-publish"
  description          = "Assumed by GitHub Actions on main in ${var.github_org} to push images to ECR Public (ADR-0024)."
  assume_role_policy   = data.aws_iam_policy_document.trust.json
  permissions_boundary = aws_iam_policy.boundary.arn
  max_session_duration = 3600
}

data "aws_iam_policy_document" "publish" {
  #checkov:skip=CKV_AWS_107:A registry push needs the ECR Public auth token and its STS bearer token; the boundary allows no other service the token could be used for.
  # Neither action accepts a resource. The bearer token is not narrowed by
  # sts:AWSServiceName: with a condition on ecr-public.amazonaws.com the
  # first live publish was refused, because ECR Public's login does not
  # present that value. A bearer token for another service is useless to
  # this role, since the boundary allows no other service's actions.
  statement {
    sid       = "AuthToken"
    actions   = ["ecr-public:GetAuthorizationToken"]
    resources = ["*"]
  }

  statement {
    sid       = "BearerToken"
    actions   = ["sts:GetServiceBearerToken"]
    resources = ["*"]
  }

  # Create on first publish, only under the organization prefix, only with
  # Project=idp-platform and a team-* Team tag, and with no other tag keys.
  # The one non-team Team value is platform, for the platform's own
  # reference app (idp-platform-apps/platform.reference-app), whose signed
  # v1 digest every new service starts on (ADR-0029).
  # CreateRepository and TagResource are the only ECR Public actions that
  # accept request tag conditions.
  statement {
    sid       = "CreateTaggedRepository"
    actions   = ["ecr-public:CreateRepository", "ecr-public:TagResource"]
    resources = [local.repository_arn]

    condition {
      test     = "StringEquals"
      variable = "aws:RequestTag/Project"
      values   = ["idp-platform"]
    }

    condition {
      test     = "StringLike"
      variable = "aws:RequestTag/Team"
      values   = ["team-*", "platform"]
    }

    condition {
      test     = "ForAllValues:StringEquals"
      variable = "aws:TagKeys"
      values   = ["Project", "Team"]
    }
  }

  statement {
    sid = "PushImages"
    actions = [
      "ecr-public:BatchCheckLayerAvailability",
      "ecr-public:InitiateLayerUpload",
      "ecr-public:UploadLayerPart",
      "ecr-public:CompleteLayerUpload",
      "ecr-public:PutImage",
      "ecr-public:DescribeRepositories",
      "ecr-public:DescribeImages",
    ]
    resources = [local.repository_arn]
  }
}

resource "aws_iam_policy" "publish" {
  name        = "idp-ci-publish"
  description = "Push-only ECR Public access under the ${var.github_org}/ prefix for idp-platform CI."
  policy      = data.aws_iam_policy_document.publish.json
}

resource "aws_iam_role_policy_attachment" "publish" {
  role       = aws_iam_role.publish.name
  policy_arn = aws_iam_policy.publish.arn
}

# Pull-only sign-in for this repository's own checks. Anonymous downloads from
# ECR Public share a data limit per address with everyone else on GitHub's
# runners, and image verification failed on it ("Data limit exceeded").
#
# Pull request runs may assume this role, so code from a pull request can too.
# It therefore holds only the two actions a registry login needs: the token
# identifies the account and can download what is public already. It cannot
# push, create, tag, delete, or read anything else.
data "aws_iam_policy_document" "pull_trust" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [data.aws_iam_openid_connect_provider.github.arn]
    }

    condition {
      test     = "StringEquals"
      variable = "${local.oidc_host}:aud"
      values   = ["sts.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "${local.oidc_host}:sub"
      values = [
        "${local.platform_repo}:pull_request",
        "${local.platform_repo}:ref:refs/heads/main",
      ]
    }
  }
}

resource "aws_iam_role" "pull" {
  name                 = "idp-ci-pull"
  description          = "Assumed by GitHub Actions in idp-platform to sign in to ECR Public for downloads only."
  assume_role_policy   = data.aws_iam_policy_document.pull_trust.json
  max_session_duration = 3600
}

data "aws_iam_policy_document" "pull" {
  #checkov:skip=CKV_AWS_107:The ECR Public login token is the purpose of this role, and the role has no other registry action the token could use.
  #checkov:skip=CKV_AWS_356:Neither action accepts a resource.
  # Not narrowed by sts:AWSServiceName, for the reason on the publish role.
  statement {
    sid       = "PublicRegistryLogin"
    actions   = ["ecr-public:GetAuthorizationToken", "sts:GetServiceBearerToken"]
    resources = ["*"]

    condition {
      test     = "StringEquals"
      variable = "aws:RequestedRegion"
      values   = [var.region]
    }
  }
}

resource "aws_iam_role_policy" "pull" {
  name   = "ecr-public-login"
  role   = aws_iam_role.pull.id
  policy = data.aws_iam_policy_document.pull.json
}
