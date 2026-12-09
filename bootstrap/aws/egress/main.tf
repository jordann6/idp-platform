# ADR-0027: per-session internet egress for the control plane. Applied at
# session start before the instance starts, destroyed at session end after it
# stops. Everything here bills hourly (about $0.05 an hour), so nothing here
# may outlive a session; the session TTL check fails while the NAT exists past
# the session window.

data "terraform_remote_state" "network" {
  backend = "s3"

  config = {
    bucket = "tf-backend-jord-projs"
    key    = "idp-platform/bootstrap/aws/network.tfstate"
    region = "us-east-1"
  }
}

locals {
  name                = "idp-platform-${var.platform_region}"
  network             = data.terraform_remote_state.network.outputs
  vpc_id              = local.network.vpc_id
  vpc_cidr            = local.network.vpc_cidr
  internet_gateway_id = local.network.internet_gateway_id
  az                  = local.network.control_plane_az
}

# Holds only the NAT gateway. Nothing launched here gets a public address.
resource "aws_subnet" "public" {
  vpc_id                  = local.vpc_id
  availability_zone       = local.az
  cidr_block              = cidrsubnet(local.vpc_cidr, 4, var.public_subnet_netnum)
  map_public_ip_on_launch = false

  tags = {
    Name = "${local.name}-egress-${local.az}"
    Tier = "public-nat-only"
  }
}

resource "aws_route_table" "public" {
  vpc_id = local.vpc_id

  tags = {
    Name = "${local.name}-egress"
  }
}

resource "aws_route" "public_internet" {
  route_table_id         = aws_route_table.public.id
  destination_cidr_block = "0.0.0.0/0"
  gateway_id             = local.internet_gateway_id
}

resource "aws_route_table_association" "public" {
  subnet_id      = aws_subnet.public.id
  route_table_id = aws_route_table.public.id
}

resource "aws_eip" "nat" {
  domain = "vpc"

  tags = {
    Name = "${local.name}-egress"
  }
}

resource "aws_nat_gateway" "egress" {
  allocation_id = aws_eip.nat.id
  subnet_id     = aws_subnet.public.id

  tags = {
    Name = "${local.name}-egress"
  }

  depends_on = [aws_route.public_internet]
}

# The only internet route a private subnet gets, and only the control-plane
# subnet's table. The shared private route table (tasks, databases) is never
# touched (ADR-0022, ADR-0027).
resource "aws_route" "control_plane_internet" {
  route_table_id         = local.network.control_plane_route_table_id
  destination_cidr_block = "0.0.0.0/0"
  nat_gateway_id         = aws_nat_gateway.egress.id
}
