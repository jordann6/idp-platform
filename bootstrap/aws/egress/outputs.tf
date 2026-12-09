output "nat_gateway_id" {
  description = "Session NAT gateway for the control plane (ADR-0027)."
  value       = aws_nat_gateway.egress.id
}
