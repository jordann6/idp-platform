variable "region" {
  description = "AWS region for the provider."
  type        = string
  default     = "us-east-1"
}

variable "owner" {
  description = "Owner tag value."
  type        = string
  default     = "jordan"
}

variable "cost_center" {
  description = "CostCenter tag value, format cc-NNNN."
  type        = string
  default     = "cc-1001"

  validation {
    condition     = can(regex("^cc-[0-9]{4}$", var.cost_center))
    error_message = "cost_center must match cc-NNNN."
  }
}

variable "platform_region" {
  description = "Platform region this control plane serves (ADR-0003). Must match the network module."
  type        = string
  default     = "us-east"
}

variable "instance_type" {
  description = "ADR-0027 sizing rule: start on t4g.large, move to t4g.xlarge only if the node passes 85% memory with all three provider sets running."
  type        = string
  default     = "t4g.large"

  validation {
    condition     = contains(["t4g.large", "t4g.xlarge"], var.instance_type)
    error_message = "instance_type must be t4g.large or t4g.xlarge (ADR-0027)."
  }
}

variable "instance_generations" {
  description = "Control plane instance generations (ADR-0028). One normally; two only during a restore, the stopped old one and the new one."
  type        = set(string)
  default     = ["b"]

  validation {
    condition     = length(var.instance_generations) >= 1 && length(var.instance_generations) <= 2 && alltrue([for g in var.instance_generations : can(regex("^[a-z]$", g))])
    error_message = "instance_generations holds one or two single lowercase letters."
  }
}

variable "active_generation" {
  description = "The generation every make target and Ansible run talks to (ADR-0028)."
  type        = string
  default     = "b"

  validation {
    condition     = contains(var.instance_generations, var.active_generation)
    error_message = "active_generation must be one of instance_generations."
  }
}

variable "root_volume_gb" {
  description = "Root gp3 volume size. Holds K3s, etcd, and every provider and app image."
  type        = number
  default     = 30
}

variable "transfer_expiry_days" {
  description = "Days before objects in the SSM transfer bucket (Ansible files, the Backstage image) expire."
  type        = number
  default     = 1
}

variable "backup_noncurrent_days" {
  description = "Days to keep noncurrent versions of etcd snapshots and key backups."
  type        = number
  default     = 30
}

variable "github_owner" {
  description = "Owner of this repository, for the session TTL check's OIDC trust."
  type        = string
  default     = "jordann6"
}

variable "github_owner_id" {
  description = "Numeric ID of the repository owner. The repository uses GitHub's immutable OIDC subject, which carries it."
  type        = string
  default     = "196278615"

  validation {
    condition     = can(regex("^[0-9]+$", var.github_owner_id))
    error_message = "github_owner_id must be numeric."
  }
}

variable "github_repo" {
  description = "This repository's name."
  type        = string
  default     = "idp-platform"
}

variable "github_repo_id" {
  description = "Numeric ID of this repository, pinned so a recreated repository with the same name cannot assume the role."
  type        = string
  default     = "1409025412"

  validation {
    condition     = can(regex("^[0-9]+$", var.github_repo_id))
    error_message = "github_repo_id must be numeric."
  }
}
