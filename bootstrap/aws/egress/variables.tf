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
  description = "Platform region this egress serves (ADR-0003). Must match the network module."
  type        = string
  default     = "us-east"
}

variable "public_subnet_netnum" {
  description = "cidrsubnet netnum for the NAT-only public /20. Clear of the private /20s at 0 and 1, the control-plane /20 at 2, and the ALB /20s at 8 and 9."
  type        = number
  default     = 10
}
