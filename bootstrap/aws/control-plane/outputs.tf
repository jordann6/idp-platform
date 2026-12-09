output "instance_id" {
  description = "The active generation's instance ID, the SSM target."
  value       = aws_instance.control_plane[var.active_generation].id
}

output "instance_ids" {
  description = "Every generation's instance ID. Two only during a restore (ADR-0028)."
  value       = { for g, i in aws_instance.control_plane : g => i.id }
}

output "backup_bucket" {
  description = "Bucket for etcd snapshots and the K3s identity backup."
  value       = aws_s3_bucket.backup.bucket
}

output "transfer_bucket" {
  description = "Bucket the aws_ssm Ansible connection and the Backstage image import use; objects expire after a day."
  value       = aws_s3_bucket.transfer.bucket
}

output "backup_kms_key_arn" {
  description = "KMS key for both buckets."
  value       = aws_kms_key.backup.arn
}

output "ttl_check_role_arn" {
  description = "Role the session TTL workflow assumes; set it as the repository variable IDP_TTL_CHECK_ROLE_ARN."
  value       = aws_iam_role.ttl_check.arn
}
