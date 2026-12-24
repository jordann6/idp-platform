output "provider_role_arn" {
  description = "Role ARN for the ClusterProviderConfig webIdentity.roleARN."
  value       = aws_iam_role.provider.arn
}

output "oidc_provider_arn" {
  description = "IAM OIDC provider ARN for the K3s issuer."
  value       = aws_iam_openid_connect_provider.k3s.arn
}

output "release_checker_role_arn" {
  description = "Role ARN of the release readiness checker (ADR-0022, AWS amendment of 2026-12-24)."
  value       = aws_iam_role.release_checker.arn
}

output "verify_bucket_name" {
  description = "Name for the Phase 0 verification Bucket managed resource."
  value       = "${var.verify_bucket_prefix}${data.aws_caller_identity.current.account_id}"
}
