# ADR-0027: the hosted control plane. One private arm64 instance reached only
# through SSM, a KMS key and bucket for etcd snapshots and the K3s identity
# backup, a short-lived transfer bucket for Ansible and images, and a
# read-only role for the scheduled session TTL check. The instance is stopped
# between sessions behind the stop guard; this root stays up for the life of v2
# and is destroyed last (v2 plan, Phase 7).

data "aws_caller_identity" "current" {}

data "aws_partition" "current" {}

data "terraform_remote_state" "network" {
  backend = "s3"

  config = {
    bucket = "tf-backend-jord-projs"
    key    = "idp-platform/bootstrap/aws/network.tfstate"
    region = "us-east-1"
  }
}

# Ubuntu 24.04 arm64, the OS the Ansible playbook targets, from Canonical's
# account. The SSM agent ships in this image. The instance ignores later AMI
# releases so a plan never replaces the control plane on its own.
data "aws_ami" "ubuntu" {
  most_recent = true
  owners      = ["099720109477"]

  filter {
    name   = "name"
    values = ["ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-arm64-server-*"]
  }

  filter {
    name   = "architecture"
    values = ["arm64"]
  }
}

locals {
  name = "idp-platform-${var.platform_region}-control-plane"
  # S3 caps bucket_prefix at 37 characters, which the full name exceeds.
  bucket_base = "idp-${var.platform_region}-cp"
  network     = data.terraform_remote_state.network.outputs
  account_id  = data.aws_caller_identity.current.account_id
  partition   = data.aws_partition.current.partition
}

# --- encryption ----------------------------------------------------------------

# The standard key policy: the account administers the key through IAM, and
# "*" in a key policy means this key only.
data "aws_iam_policy_document" "backup_key" {
  #checkov:skip=CKV_AWS_111:Key policy root statement; "*" is this key, and IAM policies grant the actual use.
  #checkov:skip=CKV_AWS_356:Key policy root statement; "*" is this key.
  #checkov:skip=CKV_AWS_109:Key policy root statement; without it the key becomes unmanageable.
  statement {
    sid       = "AccountAdministers"
    actions   = ["kms:*"]
    resources = ["*"]

    principals {
      type        = "AWS"
      identifiers = ["arn:${local.partition}:iam::${local.account_id}:root"]
    }
  }
}

# Customer managed so the key policy and CloudTrail show every use of the K3s
# identity backup ($1 a month, ADR-0027).
resource "aws_kms_key" "backup" {
  description             = "idp-platform control plane backups (etcd snapshots, K3s token, service account key, CA)."
  enable_key_rotation     = true
  deletion_window_in_days = 7
  policy                  = data.aws_iam_policy_document.backup_key.json
}

resource "aws_kms_alias" "backup" {
  name          = "alias/${local.name}-backup"
  target_key_id = aws_kms_key.backup.key_id
}

# --- buckets -------------------------------------------------------------------

# Two buckets with different lifetimes. backup keeps versioned etcd snapshots
# and the K3s identity material; transfer carries Ansible files and the
# Backstage image for a day. Neither name carries the account ID.
resource "aws_s3_bucket" "backup" {
  #checkov:skip=CKV_AWS_18:Access logging needs a third bucket; CloudTrail and the KMS key policy record every read of the backup.
  #checkov:skip=CKV_AWS_144:Cross-region replication is out of scope; a single-region demo control plane (ADR-0027).
  #checkov:skip=CKV2_AWS_62:No consumers need event notifications.
  bucket_prefix = "${local.bucket_base}-backup-"
  force_destroy = false
}

resource "aws_s3_bucket" "transfer" {
  #checkov:skip=CKV_AWS_18:Access logging needs a third bucket; objects expire after a day.
  #checkov:skip=CKV_AWS_144:Cross-region replication is out of scope; objects expire after a day.
  #checkov:skip=CKV2_AWS_62:No consumers need event notifications.
  #checkov:skip=CKV_AWS_21:Versioning would keep expired transfer objects; nothing here needs a history.
  bucket_prefix = "${local.bucket_base}-transfer-"
  force_destroy = true
}

resource "aws_s3_bucket_ownership_controls" "this" {
  for_each = { backup = aws_s3_bucket.backup.id, transfer = aws_s3_bucket.transfer.id }
  bucket   = each.value

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

# One block per bucket rather than for_each, so scanners can tie each block
# to its bucket.
resource "aws_s3_bucket_public_access_block" "backup" {
  bucket = aws_s3_bucket.backup.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_public_access_block" "transfer" {
  bucket = aws_s3_bucket.transfer.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "this" {
  for_each = { backup = aws_s3_bucket.backup.id, transfer = aws_s3_bucket.transfer.id }
  bucket   = each.value

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.backup.arn
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_versioning" "backup" {
  bucket = aws_s3_bucket.backup.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "backup" {
  bucket = aws_s3_bucket.backup.id

  rule {
    id     = "expire-noncurrent"
    status = "Enabled"

    filter {}

    noncurrent_version_expiration {
      noncurrent_days = var.backup_noncurrent_days
    }

    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }

  depends_on = [aws_s3_bucket_versioning.backup]
}

resource "aws_s3_bucket_lifecycle_configuration" "transfer" {
  bucket = aws_s3_bucket.transfer.id

  rule {
    id     = "expire-all"
    status = "Enabled"

    filter {}

    expiration {
      days = var.transfer_expiry_days
    }

    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }
}

data "aws_iam_policy_document" "tls_only" {
  for_each = { backup = aws_s3_bucket.backup.arn, transfer = aws_s3_bucket.transfer.arn }

  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [each.value, "${each.value}/*"]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "this" {
  for_each = { backup = aws_s3_bucket.backup.id, transfer = aws_s3_bucket.transfer.id }
  bucket   = each.value
  policy   = data.aws_iam_policy_document.tls_only[each.key].json

  depends_on = [aws_s3_bucket_public_access_block.backup, aws_s3_bucket_public_access_block.transfer]
}

# --- instance identity: SSM and the two buckets, nothing else ------------------

data "aws_iam_policy_document" "ec2_assume" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "instance" {
  name               = local.name
  description        = "idp-platform control plane instance: SSM, backup and transfer buckets. Providers never use it (ADR-0027, IMDS hop limit 1)."
  assume_role_policy = data.aws_iam_policy_document.ec2_assume.json
}

resource "aws_iam_role_policy_attachment" "ssm" {
  role       = aws_iam_role.instance.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

data "aws_iam_policy_document" "instance" {
  statement {
    sid       = "ListBuckets"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.backup.arn, aws_s3_bucket.transfer.arn]
  }

  statement {
    sid       = "BackupObjects"
    actions   = ["s3:GetObject", "s3:PutObject"]
    resources = ["${aws_s3_bucket.backup.arn}/*"]
  }

  # K3s prunes etcd snapshots past its retention count. Delete is limited to
  # that prefix; with versioning on, a delete only adds a marker, and the
  # lifecycle rule expires the old version after backup_noncurrent_days.
  statement {
    sid       = "PruneEtcdSnapshots"
    actions   = ["s3:DeleteObject"]
    resources = ["${aws_s3_bucket.backup.arn}/etcd/*"]
  }

  # The aws_ssm connection plugin puts, gets, and deletes its transfer files.
  statement {
    sid       = "TransferObjects"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["${aws_s3_bucket.transfer.arn}/*"]
  }

  statement {
    sid       = "BackupKey"
    actions   = ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey"]
    resources = [aws_kms_key.backup.arn]
  }
}

resource "aws_iam_role_policy" "instance" {
  name   = "backup-and-transfer"
  role   = aws_iam_role.instance.id
  policy = data.aws_iam_policy_document.instance.json
}

resource "aws_iam_instance_profile" "instance" {
  name = local.name
  role = aws_iam_role.instance.name
}

# --- network: no inbound, outbound web only ------------------------------------

resource "aws_security_group" "instance" {
  name        = local.name
  description = "idp-platform control plane. No inbound; HTTPS and HTTP out through the session NAT (ADR-0027)."
  vpc_id      = local.network.vpc_id

  tags = {
    Name = local.name
  }
}

# Cloud APIs, GitHub, registries, Sigstore, and SSM itself. No domain
# allowlist: a managed egress firewall costs more per hour than the rest of
# the design (ADR-0027).
#trivy:ignore:AWS-0104
resource "aws_vpc_security_group_egress_rule" "https" {
  security_group_id = aws_security_group.instance.id
  description       = "HTTPS to cloud APIs, GitHub, registries, Sigstore, and SSM"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "0.0.0.0/0"
}

# The Ubuntu archive serves packages over HTTP; apt verifies the signed indexes.
#trivy:ignore:AWS-0104
resource "aws_vpc_security_group_egress_rule" "http" {
  security_group_id = aws_security_group.instance.id
  description       = "HTTP to the Ubuntu archive (signed indexes)"
  ip_protocol       = "tcp"
  from_port         = 80
  to_port           = 80
  cidr_ipv4         = "0.0.0.0/0"
}

# --- the instance --------------------------------------------------------------

# One instance per generation (ADR-0028). Normally one generation exists. A
# restore adds the next one next to the stopped old instance, restores onto it,
# and moves active_generation. The old generation is removed only after P5
# passes, so until then it is the way back.
resource "aws_instance" "control_plane" {
  for_each = var.instance_generations

  #checkov:skip=CKV_AWS_126:Detailed monitoring adds a standing charge; memory is measured from inside the node (ADR-0027 sizing rule).
  ami                         = data.aws_ami.ubuntu.id
  instance_type               = var.instance_type
  subnet_id                   = local.network.control_plane_subnet_id
  vpc_security_group_ids      = [aws_security_group.instance.id]
  iam_instance_profile        = aws_iam_instance_profile.instance.name
  associate_public_ip_address = false
  ebs_optimized               = true

  instance_initiated_shutdown_behavior = "stop"

  # Pods sit one hop further from IMDS than the host, so a hop limit of 1
  # keeps every pod, providers included, away from the instance role.
  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
    instance_metadata_tags      = "disabled"
  }

  root_block_device {
    volume_type           = "gp3"
    volume_size           = var.root_volume_gb
    encrypted             = true
    delete_on_termination = true
  }

  tags = {
    Name       = "${local.name}-${each.key}"
    Role       = "idp-control-plane"
    Generation = each.key
  }

  lifecycle {
    ignore_changes = [ami]
  }
}

# The single instance from ADR-0027 becomes generation a, with no replacement.
moved {
  from = aws_instance.control_plane
  to   = aws_instance.control_plane["a"]
}

# --- session TTL check: read-only, this repository's main branch only ----------

data "aws_iam_openid_connect_provider" "github" {
  url = "https://token.actions.githubusercontent.com"
}

data "aws_iam_policy_document" "ttl_trust" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [data.aws_iam_openid_connect_provider.github.arn]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }

    # Immutable subject: owner and repository IDs, so a renamed or recreated
    # repository cannot assume the role. Scheduled runs use the default branch.
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = ["repo:${var.github_owner}@${var.github_owner_id}/${var.github_repo}@${var.github_repo_id}:ref:refs/heads/main"]
    }
  }
}

resource "aws_iam_role" "ttl_check" {
  name                 = "${local.name}-ttl-check"
  description          = "Read-only: lets the scheduled session TTL check list instances and NAT gateways (ADR-0027)."
  assume_role_policy   = data.aws_iam_policy_document.ttl_trust.json
  max_session_duration = 3600
}

data "aws_iam_policy_document" "ttl_check" {
  #checkov:skip=CKV_AWS_356:Describe calls do not support resource-level permissions.
  statement {
    sid       = "DescribeOnly"
    actions   = ["ec2:DescribeInstances", "ec2:DescribeNatGateways"]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "ttl_check" {
  name   = "describe-session-resources"
  role   = aws_iam_role.ttl_check.id
  policy = data.aws_iam_policy_document.ttl_check.json
}
