# Phase 2 cost estimate, hosted control plane

Written 2026-12-09 before anything is created, as the v2 plan requires. Prices are on-demand us-east-1 list prices read from the AWS Pricing API on 2026-12-09. Nothing here is billing data. The plan's rule is to stop if the projected total passes $100.

## What gets built

- One arm64 EC2 instance running K3s, Crossplane, Argo, Kyverno and Backstage, in its own private subnet of the bootstrap/aws/network VPC, with no public IP (ADR-0027). It is administered only through SSM.
- Internet egress for the instance. The platform VPC has none by design (ADR-0008), and the control plane must reach the Azure and GCP APIs, GitHub, ECR Public, the Crossplane and Helm registries, and Sigstore. AWS interface endpoints cannot cover those.
- An S3 location and a customer managed KMS key for the encrypted etcd snapshots and the service account signing key backup.
- One verify resource per cloud (P1), as in Phase 0.

## Sizing

The Lima VM is 4 GiB and never ran all three provider sets together. ADR-0010's measurements add up as follows for all three clouds at once, with the database sub-providers installed.

| Component | Measured or estimated |
|---|---|
| AWS family, ecs, elbv2, rds | about 2.1 GiB (rds estimated from the other sub-providers) |
| GCP family, cloudrun, sql | about 0.6 GiB |
| Azure family, containerapp, dbforpostgresql | about 0.8 GiB |
| K3s server after days up | about 1.7 GiB |
| Crossplane, functions, Argo, Kyverno, Backstage | about 1.5 GiB (Kyverno estimated) |
| OS and SSM agent | about 0.4 GiB |
| Total | about 7.1 GiB |

That is tight on an 8 GiB t4g.large. The plan's rule stands, so the instance starts as t4g.large, memory is measured during bootstrap and reconcile, and it moves to t4g.xlarge (16 GiB) if the node passes 85% with all three sets running. Both are priced below.

## Unit prices

| Item | Price |
|---|---|
| t4g.large | $0.0672 per hour |
| t4g.xlarge | $0.1344 per hour |
| gp3 volume | $0.08 per GB month |
| NAT gateway | $0.045 per hour, plus $0.045 per GB processed |
| Public IPv4 (the NAT gateway's Elastic IP) | $0.005 per hour |
| Interface endpoint | $0.01 per hour per AZ, plus $0.01 per GB |
| KMS customer managed key | $1 per month, $0.03 per 10,000 requests |
| S3 Standard | $0.023 per GB month |
| CloudWatch Logs | $0.50 per GB ingested, $0.03 per GB month stored |
| SSM Session Manager and port forwarding | no charge |
| AWS Budgets (one per account already exists) | no charge for the first two |
| Stale resource check on a GitHub Actions schedule in this public repository | no charge |

## Egress options

| Option | Per hour | Fits ADR-0008 (private by default) |
|---|---|---|
| A. NAT gateway in one AZ, created per session | $0.050 | Yes. No inbound path and no public IP on the instance |
| A plus SSM interface endpoints (ssm, ssmmessages, ec2messages in one AZ) | $0.080 | Yes. Only adds SSM access while the NAT is down, which the session model never needs |
| B. Public subnet, public IPv4 on the instance, no inbound rules | $0.005 | Partly. No open port, but the instance has a public address, against ADR-0008 |

Recommendation. Option A, with the NAT gateway in a session root next to bootstrap/aws/ingress so it is created and destroyed with each session. No interface endpoints and no private hosted zone, because the instance is reached by instance ID through SSM.

## Session model

The instance runs only during a session and is stopped between sessions, behind the existing stop guard, so a stop with live managed resources is refused. Always on, the recommended setup would cost about $49 a month for t4g.large plus about $37 for the NAT gateway, which would pass the $100 ceiling in about five weeks.

Assumptions. Phase 2 takes three sessions of six hours. The P5 restore runs a second instance for three hours. Each full bootstrap pulls about 6 GB of images through the NAT gateway, and Phase 2 does two (the first build and the P5 restore).

## Phase 2 estimate

| Line item | Basis | t4g.large | t4g.xlarge |
|---|---|---|---|
| Compute | 18 h plus 3 h for the P5 instance | $1.41 | $2.82 |
| NAT gateway and its IPv4 | 21 h at $0.050 | $1.05 | $1.05 |
| NAT data processing | 12 GB | $0.54 | $0.54 |
| EBS gp3, 30 GB, kept while stopped | one month, plus the P5 volume for a day | $2.48 | $2.48 |
| KMS key for backups | one month | $1.00 | $1.00 |
| S3 for snapshots and the key backup | under 1 GB | $0.02 | $0.02 |
| CloudWatch Logs for SSM sessions and K3s | under 0.5 GB | $0.25 | $0.25 |
| Verify resources on AWS, Azure and GCP | a bucket, a resource group, a bucket, deleted the same session | $0.01 | $0.01 |
| Data transfer out | small API traffic, inside the account's 100 GB free monthly allowance | $0.00 | $0.00 |
| Total | | about $6.76 | about $8.17 |

## Projection for the rest of v2

The control plane's share, if Phases 2 to 6 take 20 sessions of six hours over two months.

| Line item | t4g.large | t4g.xlarge |
|---|---|---|
| Compute, 120 h | $8.06 | $16.13 |
| NAT gateway and IPv4, 120 h | $6.00 | $6.00 |
| NAT data, 30 GB | $1.35 | $1.35 |
| Standing EBS, KMS, S3 and logs, two months | $7.34 | $7.34 |
| Total | about $23 | about $31 |

The plan expected $25 to $50 for all of v2 with the control plane on the laptop. Hosting it adds about $23 to $31, which leaves about $69 to $77 under the ceiling for the Phase 3 to 6 demo workloads (databases, load balancers, task endpoints and runtimes on three clouds). Those are itemized at the start of Phase 3, against the same $100 rule.

## Not counted

- Spot instances. Spot is cheaper, but an interruption mid-session takes etcd down with it, so Spot is not used for the control plane.
- Billing that lands a few days late, which the Phase 7 billing check covers.
