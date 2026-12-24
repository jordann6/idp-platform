data "aws_caller_identity" "current" {}

data "terraform_remote_state" "issuer" {
  backend = "s3"

  config = {
    bucket = "tf-backend-jord-projs"
    key    = "idp-platform/bootstrap/aws/oidc-issuer.tfstate"
    region = "us-east-1"
  }
}

locals {
  app_roles = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:role${var.app_role_path}*"
  # The same roles as IAM names them before they exist: no path (see
  # ObserveAppRolesBeforeCreate). Composed names are idp-<namespace>-<name>-<hash>.
  app_roles_unpathed = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:role/idp-team-*"
  app_secrets        = "arn:aws:secretsmanager:${var.region}:${data.aws_caller_identity.current.account_id}:secret:${var.secret_name_prefix}*"
  issuer_url         = data.terraform_remote_state.issuer.outputs.issuer_url
  issuer_host        = trimprefix(local.issuer_url, "https://")
  subjects           = [for sa in var.provider_service_accounts : "system:serviceaccount:${var.crossplane_namespace}:${sa}"]
}

# AWS side of ADR-0001: trust the K3s service account issuer. STS fetches the
# JWKS from the issuer URL at AssumeRoleWithWebIdentity time, so the discovery
# documents must be published (oidc-issuer, publish_discovery_docs = true).
resource "aws_iam_openid_connect_provider" "k3s" {
  url            = local.issuer_url
  client_id_list = ["sts.amazonaws.com"]
}

data "aws_iam_policy_document" "trust" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.k3s.arn]
    }

    condition {
      test     = "StringEquals"
      variable = "${local.issuer_host}:aud"
      values   = ["sts.amazonaws.com"]
    }

    # Exact subjects, not a wildcard, so the trust matches the Azure and GCP
    # models and a new provider cannot assume the role without a reviewed diff.
    condition {
      test     = "StringEquals"
      variable = "${local.issuer_host}:sub"
      values   = local.subjects
    }
  }
}

# Ceiling on anything the provider role can ever be granted, whatever later
# phases attach. The allowed services are the paved-road menu; adding a new
# infra type means widening this list in a reviewed diff. IAM enters only for
# the per-app role path (ADR-0029), Organizations and account APIs never do,
# and nothing runs outside the region.
#trivy:ignore:AWS-0345
data "aws_iam_policy_document" "boundary" {
  #checkov:skip=CKV_AWS_111:Permissions boundary, a ceiling that grants nothing; identity policies scope resources.
  #checkov:skip=CKV_AWS_109:Permissions boundary, a ceiling that grants nothing; identity policies scope resources.
  #checkov:skip=CKV_AWS_356:Permissions boundary, a ceiling that grants nothing; identity policies scope resources.
  statement {
    sid = "PavedRoadServices"
    actions = [
      "s3:*",
      "rds:*",
      "ec2:*",
      "kms:*",
      "eks:*",
      "ecs:*",
      "elasticloadbalancing:*",
      "logs:*",
      "cloudwatch:*",
      "secretsmanager:*",
    ]
    resources = ["*"]
  }

  # ADR-0029 decision 1: IAM enters the ceiling for one path only. A role
  # under /idp-apps/ is a web service's own execution role, and the identity
  # policy below lets the provider create one only with the app boundary.
  statement {
    sid = "AppRolesOnly"
    actions = [
      "iam:CreateRole",
      "iam:DeleteRole",
      "iam:GetRole",
      "iam:TagRole",
      "iam:UntagRole",
      "iam:UpdateAssumeRolePolicy",
      "iam:PutRolePolicy",
      "iam:DeleteRolePolicy",
      "iam:GetRolePolicy",
      "iam:ListRolePolicies",
      "iam:ListAttachedRolePolicies",
      "iam:ListInstanceProfilesForRole",
      "iam:PassRole",
    ]
    resources = [local.app_roles]
  }

  # The ceiling for ObserveAppRolesBeforeCreate in phase3: without it the
  # boundary caps that read-only grant at the path too.
  statement {
    sid       = "ObserveAppRolesBeforeCreate"
    actions   = ["iam:GetRole", "iam:GetRolePolicy"]
    resources = [local.app_roles_unpathed]
  }

  statement {
    sid    = "KeepBoundaries"
    effect = "Deny"
    actions = [
      "iam:DeleteRolePermissionsBoundary",
      "iam:PutRolePermissionsBoundary",
      "iam:CreatePolicyVersion",
      "iam:SetDefaultPolicyVersion",
      "iam:AttachRolePolicy",
    ]
    resources = ["*"]
  }

  # Phase 4: ECS needs a task execution role passed to it. PassRole changes
  # no IAM state, and the ceiling allows passing exactly one role, so the
  # boundary still denies every IAM change.
  statement {
    sid       = "PassWebServiceExecutionRole"
    actions   = ["iam:PassRole"]
    resources = ["arn:aws:iam::${data.aws_caller_identity.current.account_id}:role/${var.web_execution_role_name}"]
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
  name        = "idp-crossplane-provider-aws-boundary"
  description = "Permissions boundary for the idp-platform Crossplane AWS provider role."
  policy      = data.aws_iam_policy_document.boundary.json
}

resource "aws_iam_role" "provider" {
  name                 = "idp-crossplane-provider-aws"
  description          = "Assumed by idp-platform Crossplane AWS providers via K3s OIDC web identity."
  assume_role_policy   = data.aws_iam_policy_document.trust.json
  permissions_boundary = aws_iam_policy.boundary.arn
  max_session_duration = 3600
}

# Phase 0: exactly what the verification Bucket needs, on the verification
# prefix only. Phase 1 adds RDS as its own reviewed diff below.
data "aws_iam_policy_document" "phase0" {
  statement {
    sid = "VerifyBucketLifecycle"
    actions = [
      "s3:CreateBucket",
      "s3:DeleteBucket",
      "s3:ListBucket",
      "s3:Get*",
      "s3:PutBucketTagging",
      "s3:PutBucketPublicAccessBlock",
      "s3:PutBucketOwnershipControls",
      "s3:PutEncryptionConfiguration",
      "s3:PutBucketVersioning",
    ]
    resources = ["arn:aws:s3:::${var.verify_bucket_prefix}*"]
  }
}

resource "aws_iam_policy" "phase0" {
  name        = "idp-crossplane-provider-aws-phase0"
  description = "Phase 0 verification permissions for the idp-platform Crossplane AWS provider."
  policy      = data.aws_iam_policy_document.phase0.json
}

resource "aws_iam_role_policy_attachment" "phase0" {
  role       = aws_iam_role.provider.name
  policy_arn = aws_iam_policy.phase0.arn
}

locals {
  rds_arn_prefix = "arn:aws:rds:${var.region}:${data.aws_caller_identity.current.account_id}"
  db_arn         = "${local.rds_arn_prefix}:db:${var.db_identifier_prefix}*"

  # CreateDBInstance and ModifyDBInstance authorize against every resource the
  # instance references, not only the instance itself.
  db_dependency_arns = [
    "${local.rds_arn_prefix}:subgrp:${var.db_subnet_group_name}",
    "${local.rds_arn_prefix}:pg:default.postgres${var.postgres_major_version}",
    "${local.rds_arn_prefix}:og:default:postgres-${var.postgres_major_version}",
  ]
}

# Phase 1: RDS instance lifecycle for the xdatabase-aws Composition, on the
# platform identifier prefix only. Creation requires the Project tag and
# changes require it on the existing instance, so the role cannot touch an
# RDS instance it did not create. No ec2 write access: networking is shared
# bootstrap (ADR-0008). The RDS service-linked role already exists, so no IAM.
data "aws_iam_policy_document" "phase1" {
  statement {
    sid       = "CreateTaggedPlatformDatabases"
    actions   = ["rds:CreateDBInstance", "rds:AddTagsToResource"]
    resources = [local.db_arn]

    condition {
      test     = "StringEquals"
      variable = "aws:RequestTag/Project"
      values   = ["idp-platform"]
    }
  }

  statement {
    sid       = "ManagePlatformDatabases"
    actions   = ["rds:ModifyDBInstance", "rds:DeleteDBInstance", "rds:RebootDBInstance"]
    resources = [local.db_arn]

    condition {
      test     = "StringEquals"
      variable = "aws:ResourceTag/Project"
      values   = ["idp-platform"]
    }
  }

  # Tag changes on an instance the platform already owns: an Owner or
  # Environment edit, or the provider's crossplane-name tag after a control
  # plane rebuild gives the MR a new name (ADR-0017). AddTagsToResource only
  # carries the changed tags, so the create-time RequestTag/Project condition
  # above cannot match it. The Project tag itself can be neither changed to
  # another value nor removed, so the role cannot release an instance from
  # its own scope.
  statement {
    sid       = "RetagPlatformDatabases"
    actions   = ["rds:AddTagsToResource"]
    resources = [local.db_arn]

    condition {
      test     = "StringEquals"
      variable = "aws:ResourceTag/Project"
      values   = ["idp-platform"]
    }

    condition {
      test     = "StringEqualsIfExists"
      variable = "aws:RequestTag/Project"
      values   = ["idp-platform"]
    }
  }

  statement {
    sid       = "UntagPlatformDatabases"
    actions   = ["rds:RemoveTagsFromResource"]
    resources = [local.db_arn]

    condition {
      test     = "StringEquals"
      variable = "aws:ResourceTag/Project"
      values   = ["idp-platform"]
    }

    condition {
      test     = "ForAllValues:StringNotEquals"
      variable = "aws:TagKeys"
      values   = ["Project"]
    }
  }

  statement {
    sid       = "ReferencePlatformDependencies"
    actions   = ["rds:CreateDBInstance", "rds:ModifyDBInstance"]
    resources = local.db_dependency_arns
  }

  statement {
    sid       = "ReadPlatformDatabases"
    actions   = ["rds:ListTagsForResource"]
    resources = [local.db_arn]
  }

  # The provider looks an instance up by filter before it knows its resource
  # ID, so AWS evaluates DescribeDBInstances against db:* in this account and
  # region. Read only (ADR-0014).
  statement {
    sid       = "DescribeDatabasesByFilter"
    actions   = ["rds:DescribeDBInstances"]
    resources = ["${local.rds_arn_prefix}:db:*"]
  }
}

resource "aws_iam_policy" "phase1" {
  name        = "idp-crossplane-provider-aws-phase1"
  description = "Phase 1 RDS permissions for the idp-platform Crossplane AWS provider."
  policy      = data.aws_iam_policy_document.phase1.json
}

resource "aws_iam_role_policy_attachment" "phase1" {
  role       = aws_iam_role.provider.name
  policy_arn = aws_iam_policy.phase1.arn
}

locals {
  ecs_arn_prefix  = "arn:aws:ecs:${var.region}:${data.aws_caller_identity.current.account_id}"
  elb_arn_prefix  = "arn:aws:elasticloadbalancing:${var.region}:${data.aws_caller_identity.current.account_id}"
  web_service     = "${local.ecs_arn_prefix}:service/${var.web_cluster_name}/${var.web_name_prefix}*"
  web_taskdef     = "${local.ecs_arn_prefix}:task-definition/${var.web_name_prefix}*:*"
  web_deployments = "${local.ecs_arn_prefix}:service-deployment/${var.web_cluster_name}/${var.web_name_prefix}*/*"
  web_tg          = "${local.elb_arn_prefix}:targetgroup/${var.web_name_prefix}*/*"
  web_listeners   = "${local.elb_arn_prefix}:listener/app/${var.web_alb_name_prefix}*/*/*"
  web_rules       = "${local.elb_arn_prefix}:listener-rule/app/${var.web_alb_name_prefix}*/*/*/*"
}

# Phase 4: ECS services, task definitions, target groups, and listener rules
# for the xwebservice-aws Composition (ADR-0022). Services, task definitions,
# and target groups are scoped like RDS: the idp- prefix, the Project tag on
# create, and the Project tag on every change. Listener rules are scoped to
# the platform's own ALBs instead, because every rule on them is the
# platform's, the same boundary-by-container trade Azure makes with its data
# resource group (ADR-0021). No ec2 write: the network and security groups
# are bootstrap. The only role that can be passed is the shared execution
# role.
#trivy:ignore:AWS-0342
data "aws_iam_policy_document" "phase4" {
  #checkov:skip=CKV_AWS_356:Task definition register, deregister, and describe and the ELB describe calls do not support resource-level permissions; each is conditioned or read-only.
  #checkov:skip=CKV_AWS_111:Task definition register and deregister do not support resource-level permissions; register requires the Project request tag.
  statement {
    sid       = "RegisterTaggedTaskDefinitions"
    actions   = ["ecs:RegisterTaskDefinition"]
    resources = ["*"]

    condition {
      test     = "StringEquals"
      variable = "aws:RequestTag/Project"
      values   = ["idp-platform"]
    }
  }

  # Deregistering only marks a revision inactive; running tasks are not
  # affected. The action has no resource-level permissions.
  statement {
    sid       = "ManageTaskDefinitions"
    actions   = ["ecs:DeregisterTaskDefinition", "ecs:DescribeTaskDefinition"]
    resources = ["*"]
  }

  statement {
    sid       = "CreateTaggedWebServices"
    actions   = ["ecs:CreateService"]
    resources = [local.web_service]

    condition {
      test     = "StringEquals"
      variable = "aws:RequestTag/Project"
      values   = ["idp-platform"]
    }
  }

  statement {
    sid       = "ManageWebServices"
    actions   = ["ecs:UpdateService", "ecs:DeleteService"]
    resources = [local.web_service]

    condition {
      test     = "StringEquals"
      variable = "aws:ResourceTag/Project"
      values   = ["idp-platform"]
    }
  }

  statement {
    sid       = "ReadWebServices"
    actions   = ["ecs:DescribeServices", "ecs:ListTagsForResource"]
    resources = [local.web_service, local.web_taskdef]
  }

  # B3, 2026-12-21. xwebservice-aws sets waitForSteadyState on updates, and
  # the provider's wait finds the service deployment it started and reads its
  # status, so a circuit breaker rollback fails the apply instead of reading
  # as done. Read only, on the platform's services and their deployments.
  statement {
    sid       = "ReadWebServiceDeployments"
    actions   = ["ecs:ListServiceDeployments", "ecs:DescribeServiceDeployments"]
    resources = [local.web_service, local.web_deployments]
  }

  # Tags at create time: ECS authorizes TagResource separately when a create
  # call carries tags.
  statement {
    sid       = "TagOnCreate"
    actions   = ["ecs:TagResource"]
    resources = [local.web_service, local.web_taskdef]

    condition {
      test     = "StringEquals"
      variable = "ecs:CreateAction"
      values   = ["CreateService", "RegisterTaskDefinition"]
    }
  }

  # Same retag and untag rules as RDS (ADR-0017 amendment in PR #23): changes
  # on resources the platform owns, never to or away from the Project tag.
  statement {
    sid       = "RetagWebResources"
    actions   = ["ecs:TagResource"]
    resources = [local.web_service, local.web_taskdef]

    condition {
      test     = "StringEquals"
      variable = "aws:ResourceTag/Project"
      values   = ["idp-platform"]
    }

    condition {
      test     = "StringEqualsIfExists"
      variable = "aws:RequestTag/Project"
      values   = ["idp-platform"]
    }
  }

  statement {
    sid       = "UntagWebResources"
    actions   = ["ecs:UntagResource"]
    resources = [local.web_service, local.web_taskdef]

    condition {
      test     = "StringEquals"
      variable = "aws:ResourceTag/Project"
      values   = ["idp-platform"]
    }

    condition {
      test     = "ForAllValues:StringNotEquals"
      variable = "aws:TagKeys"
      values   = ["Project"]
    }
  }

  statement {
    sid       = "CreateTaggedTargetGroups"
    actions   = ["elasticloadbalancing:CreateTargetGroup"]
    resources = [local.web_tg]

    condition {
      test     = "StringEquals"
      variable = "aws:RequestTag/Project"
      values   = ["idp-platform"]
    }
  }

  statement {
    sid = "ManageTargetGroups"
    actions = [
      "elasticloadbalancing:ModifyTargetGroup",
      "elasticloadbalancing:ModifyTargetGroupAttributes",
      "elasticloadbalancing:DeleteTargetGroup",
      "elasticloadbalancing:RemoveTags",
    ]
    resources = [local.web_tg]

    condition {
      test     = "StringEquals"
      variable = "aws:ResourceTag/Project"
      values   = ["idp-platform"]
    }

    condition {
      test     = "ForAllValues:StringNotEquals"
      variable = "aws:TagKeys"
      values   = ["Project"]
    }
  }

  # AddTags on a target group: at create (CreateAction) or as a change on one
  # the platform already owns, and never to another Project value.
  statement {
    sid       = "TagTargetGroups"
    actions   = ["elasticloadbalancing:AddTags"]
    resources = [local.web_tg]

    condition {
      test     = "StringEqualsIfExists"
      variable = "aws:RequestTag/Project"
      values   = ["idp-platform"]
    }
  }

  statement {
    sid = "ManageRulesOnPlatformListeners"
    actions = [
      "elasticloadbalancing:CreateRule",
      "elasticloadbalancing:ModifyRule",
      "elasticloadbalancing:DeleteRule",
      "elasticloadbalancing:SetRulePriorities",
      "elasticloadbalancing:AddTags",
      "elasticloadbalancing:RemoveTags",
    ]
    resources = [local.web_listeners, local.web_rules]
  }

  statement {
    sid       = "DescribeLoadBalancing"
    actions   = ["elasticloadbalancing:Describe*"]
    resources = ["*"]
  }

  statement {
    sid       = "PassExecutionRoleToEcsTasks"
    actions   = ["iam:PassRole"]
    resources = ["arn:aws:iam::${data.aws_caller_identity.current.account_id}:role/${var.web_execution_role_name}"]

    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_policy" "phase4" {
  name        = "idp-crossplane-provider-aws-phase4"
  description = "Phase 4 ECS and ELB permissions for the idp-platform Crossplane AWS provider."
  policy      = data.aws_iam_policy_document.phase4.json
}

resource "aws_iam_role_policy_attachment" "phase4" {
  role       = aws_iam_role.provider.name
  policy_arn = aws_iam_policy.phase4.arn
}

# ADR-0029 decision 1. The ceiling for every per-app role: pull its image
# through the ECR pull-through cache, write its logs, and read platform
# secrets. The Composition gives each role an inline policy naming its own
# secret only; this boundary is what holds if that policy is ever wrong.
# The provider can attach this boundary but cannot edit it (KeepBoundaries).
#trivy:ignore:AWS-0345
data "aws_iam_policy_document" "app_boundary" {
  #checkov:skip=CKV_AWS_111:Permissions boundary, a ceiling that grants nothing; each role's inline policy scopes resources.
  #checkov:skip=CKV_AWS_356:Permissions boundary, a ceiling that grants nothing; each role's inline policy scopes resources.
  #checkov:skip=CKV_AWS_109:Permissions boundary, a ceiling that grants nothing; each role's inline policy scopes resources.
  statement {
    sid = "PullAndLog"
    actions = [
      "ecr:GetAuthorizationToken",
      "ecr:BatchGetImage",
      "ecr:GetDownloadUrlForLayer",
      "ecr:BatchCheckLayerAvailability",
      "ecr:BatchImportUpstreamImage",
      "ecr:CreateRepository",
      "logs:CreateLogStream",
      "logs:PutLogEvents",
    ]
    resources = ["*"]
  }

  statement {
    sid       = "ReadPlatformSecrets"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [local.app_secrets]
  }
}

resource "aws_iam_policy" "app_boundary" {
  name        = "idp-app-boundary"
  description = "Permissions boundary for per-app ECS execution roles the idp-platform Crossplane AWS provider creates."
  policy      = data.aws_iam_policy_document.app_boundary.json
}

# Phase 3 (ADR-0029): per-app execution roles and the Secrets Manager secrets
# the Database Compositions write. A role can be created, or given an inline
# policy, only with the app boundary on it. Secrets are created only under
# the platform prefix and with the Project tag.
data "aws_iam_policy_document" "phase3" {
  statement {
    sid       = "CreateBoundedAppRoles"
    actions   = ["iam:CreateRole", "iam:PutRolePolicy"]
    resources = [local.app_roles]

    condition {
      test     = "StringEquals"
      variable = "iam:PermissionsBoundary"
      values   = [aws_iam_policy.app_boundary.arn]
    }
  }

  # TagRole takes no iam:PermissionsBoundary key, so it cannot sit with
  # CreateRole above: the statement would never match, and CreateRole with
  # tags is also authorized as TagRole. The path scopes it, as for UntagRole,
  # because no role on that path can exist without the app boundary.
  statement {
    sid = "ManageAppRoles"
    actions = [
      "iam:DeleteRole",
      "iam:GetRole",
      "iam:TagRole",
      "iam:UntagRole",
      "iam:UpdateAssumeRolePolicy",
      "iam:DeleteRolePolicy",
      "iam:GetRolePolicy",
      "iam:ListRolePolicies",
      "iam:ListAttachedRolePolicies",
      "iam:ListInstanceProfilesForRole",
    ]
    resources = [local.app_roles]
  }

  # IAM authorizes GetRole and GetRolePolicy on a role that does not exist yet
  # against its ARN without the path, so the path-scoped statements above
  # cannot match the provider's first observe and it gets AccessDenied, not
  # NoSuchEntity, and never creates the role (AWS live session 2026-12-20).
  # Read-only, by the app role name prefix; create, pass and the boundary
  # stay scoped to the path.
  statement {
    sid       = "ObserveAppRolesBeforeCreate"
    actions   = ["iam:GetRole", "iam:GetRolePolicy"]
    resources = [local.app_roles_unpathed]
  }

  statement {
    sid       = "PassAppRolesToEcsTasks"
    actions   = ["iam:PassRole"]
    resources = [local.app_roles]

    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ecs-tasks.amazonaws.com"]
    }
  }

  statement {
    sid       = "CreateTaggedPlatformSecrets"
    actions   = ["secretsmanager:CreateSecret", "secretsmanager:TagResource"]
    resources = [local.app_secrets]

    condition {
      test     = "StringEquals"
      variable = "aws:RequestTag/Project"
      values   = ["idp-platform"]
    }
  }

  # GetSecretValue and ListSecretVersionIds are here because the provider
  # reads a secret version back to observe it: it lists the version IDs to
  # find its own, then reads that value, which is one it wrote. Without
  # ListSecretVersionIds the SecretVersion never turns Ready (AWS live
  # session 2026-12-20).
  statement {
    sid = "ManagePlatformSecrets"
    actions = [
      "secretsmanager:DescribeSecret",
      "secretsmanager:GetSecretValue",
      "secretsmanager:ListSecretVersionIds",
      "secretsmanager:PutSecretValue",
      "secretsmanager:UpdateSecret",
      "secretsmanager:UpdateSecretVersionStage",
      "secretsmanager:DeleteSecret",
      "secretsmanager:GetResourcePolicy",
    ]
    resources = [local.app_secrets]
  }

  # Tag changes on a secret the platform already owns, as for RDS
  # (ADR-0017): an Owner or Environment edit, or the provider's crossplane-name
  # tag when a retained secret is re-adopted by a new MR after a control plane
  # rebuild. TagResource then carries only the changed tags, so the create-time
  # RequestTag/Project condition above cannot match it. The Project tag can be
  # neither changed to another value nor removed, so the role cannot release a
  # secret from its own scope.
  statement {
    sid       = "RetagPlatformSecrets"
    actions   = ["secretsmanager:TagResource"]
    resources = [local.app_secrets]

    condition {
      test     = "StringEquals"
      variable = "aws:ResourceTag/Project"
      values   = ["idp-platform"]
    }

    condition {
      test     = "StringEqualsIfExists"
      variable = "aws:RequestTag/Project"
      values   = ["idp-platform"]
    }
  }

  statement {
    sid       = "UntagPlatformSecrets"
    actions   = ["secretsmanager:UntagResource"]
    resources = [local.app_secrets]

    condition {
      test     = "StringEquals"
      variable = "aws:ResourceTag/Project"
      values   = ["idp-platform"]
    }

    condition {
      test     = "ForAllValues:StringNotEquals"
      variable = "aws:TagKeys"
      values   = ["Project"]
    }
  }
}

resource "aws_iam_policy" "phase3" {
  name        = "idp-crossplane-provider-aws-phase3"
  description = "Phase 3 per-app execution roles and platform secrets for the idp-platform Crossplane AWS provider."
  policy      = data.aws_iam_policy_document.phase3.json
}

resource "aws_iam_role_policy_attachment" "phase3" {
  role       = aws_iam_role.provider.name
  policy_arn = aws_iam_policy.phase3.arn
}

# ADR-0022, AWS amendment of 2026-12-24: the release readiness checker's own
# role, assumed the way the providers assume theirs, with a projected token and
# no stored key. It may list the services of the web cluster and describe the
# platform's own, and cannot use the provider's role, which can write.
data "aws_iam_policy_document" "release_checker_trust" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.k3s.arn]
    }

    condition {
      test     = "StringEquals"
      variable = "${local.issuer_host}:aud"
      values   = ["sts.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "${local.issuer_host}:sub"
      values   = ["system:serviceaccount:aws-release-checker:aws-release-checker"]
    }
  }
}

data "aws_iam_policy_document" "release_checker" {
  #checkov:skip=CKV_AWS_356:ListServices has no resource type, so it is limited by the ecs:cluster condition key instead.
  statement {
    sid       = "ListWebClusterServices"
    actions   = ["ecs:ListServices"]
    resources = ["*"]

    condition {
      test     = "ArnEquals"
      variable = "ecs:cluster"
      values   = ["${local.ecs_arn_prefix}:cluster/${var.web_cluster_name}"]
    }
  }

  # No condition on the Project tag. A service deleted between the two calls
  # has no tags, so it could be refused instead of reported as missing, and one
  # refusal fails the reading of every service.
  statement {
    sid       = "DescribeWebServices"
    actions   = ["ecs:DescribeServices"]
    resources = [local.web_service]
  }
}

resource "aws_iam_role" "release_checker" {
  name                 = "idp-aws-release-checker"
  description          = "Assumed by the idp-platform AWS release readiness checker via K3s OIDC web identity. Read only."
  assume_role_policy   = data.aws_iam_policy_document.release_checker_trust.json
  permissions_boundary = aws_iam_policy.boundary.arn
  max_session_duration = 3600
}

resource "aws_iam_policy" "release_checker" {
  name        = "idp-aws-release-checker"
  description = "Read the rollout state of the platform's ECS services, for the release readiness checker."
  policy      = data.aws_iam_policy_document.release_checker.json
}

resource "aws_iam_role_policy_attachment" "release_checker" {
  role       = aws_iam_role.release_checker.name
  policy_arn = aws_iam_policy.release_checker.arn
}
