output "vpc_id" {
  description = "Shared platform VPC ID."
  value       = aws_vpc.platform.id
}

output "vpc_cidr" {
  description = "Shared platform VPC CIDR, the source for platform-network ingress intent."
  value       = aws_vpc.platform.cidr_block
}

output "private_subnet_ids" {
  description = "Private subnet IDs, one per AZ."
  value       = aws_subnet.private[*].id
}

output "db_subnet_group_name" {
  description = "RDS subnet group for the xdatabase-aws Composition (EnvironmentConfig platform-regions)."
  value       = aws_db_subnet_group.platform.name
}

output "postgres_security_group_id" {
  description = "Shared Postgres security group for the xdatabase-aws Composition (EnvironmentConfig platform-regions)."
  value       = aws_security_group.postgres.id
}

output "internet_gateway_id" {
  description = "The VPC's internet gateway, shared by the egress and ingress session roots (ADR-0027)."
  value       = aws_internet_gateway.platform.id
}

output "control_plane_subnet_id" {
  description = "Private subnet for the control plane instance (ADR-0027)."
  value       = aws_subnet.control_plane.id
}

output "control_plane_route_table_id" {
  description = "Route table of the control-plane subnet; the egress root adds the session NAT route to it."
  value       = aws_route_table.control_plane.id
}

output "control_plane_az" {
  description = "Availability zone of the control-plane subnet; the egress root puts its NAT gateway here."
  value       = aws_subnet.control_plane.availability_zone
}
