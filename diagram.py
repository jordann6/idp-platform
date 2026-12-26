"""Architecture diagrams for the README, rendered to docs/*.png.

Run from the repository root: python3 diagram.py
Vendor icons come from the diagrams library; Crossplane, Kyverno, and
Backstage use the CNCF artwork, and Artifact Registry the Google Cloud icon
pack, both saved under docs/icons.
"""

import os

from diagrams import Cluster, Diagram, Edge
from diagrams.aws.compute import ECR, Fargate
from diagrams.aws.database import RDSPostgresqlInstance
from diagrams.aws.ml import Bedrock
from diagrams.aws.network import CloudFront
from diagrams.aws.security import IAMRole, SecretsManager
from diagrams.aws.storage import S3
from diagrams.azure.compute import ContainerApps
from diagrams.azure.database import DatabaseForPostgresqlServers
from diagrams.azure.identity import ManagedIdentities
from diagrams.azure.security import KeyVaults
from diagrams.custom import Custom
from diagrams.gcp.compute import Run
from diagrams.gcp.database import SQL
from diagrams.gcp.security import Iam, SecretManager
from diagrams.k8s.compute import Deploy
from diagrams.onprem.ci import GithubActions
from diagrams.onprem.client import Users
from diagrams.onprem.container import K3S
from diagrams.onprem.gitops import ArgoCD
from diagrams.onprem.vcs import Github

ICONS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "docs", "icons")
GRAPH = {"fontsize": "20", "bgcolor": "white", "pad": "0.6", "nodesep": "0.5", "ranksep": "0.9"}


def crossplane(label):
    return Custom(label, f"{ICONS}/crossplane.png")


def kyverno(label):
    return Custom(label, f"{ICONS}/kyverno.png")


def backstage(label):
    return Custom(label, f"{ICONS}/backstage.png")


with Diagram(
    "idp-platform: one API, three clouds",
    filename="docs/architecture",
    outformat="png",
    graph_attr={**GRAPH, "splines": "spline", "compound": "true", "nodesep": "0.7", "ranksep": "1.5"},
    show=False,
    direction="LR",
):
    dev = Users("Developer")

    with Cluster("Two ways to ask, one kind of answer: a pull request"):
        portal = backstage("Backstage\ntemplates, catalog,\nStatus tab")
        copilot = Bedrock("FinOps copilot\nplain language to a claim\nnever merges")

    with Cluster("GitHub", graph_attr={"margin": "50"}):
        repo = Github("jordann6/idp-platform\nclaims, Compositions, policies\nchecks and one approval")
        app_repo = GithubActions("idp-platform-apps/<team>.<name>\nbuild, sign, SBOM")

    registry = ECR("ECR Public\nsigned images")

    with Cluster("Control plane: K3s on one private EC2 instance, SSM only"):
        argo = ArgoCD("Argo CD\nsyncs main")
        policy = kyverno("Kyverno\n13 validating policies\n1 image signature policy")
        xp = crossplane("Crossplane\nDatabase, WebService\none Composition per cloud")
        status = Deploy("status API\nread only, per team")

    with Cluster("AWS, us-east-1", graph_attr={"margin": "20"}):
        aws_app = Fargate("ECS Fargate\nbehind a shared ALB")
        aws_rest = [RDSPostgresqlInstance("RDS PostgreSQL"), SecretsManager("Secrets Manager")]

    with Cluster("GCP, us-east1", graph_attr={"margin": "20"}):
        gcp_app = Run("Cloud Run")
        gcp_rest = [SQL("Cloud SQL PostgreSQL"), SecretManager("Secret Manager")]

    with Cluster("Azure, eastus2", graph_attr={"margin": "20"}):
        az_app = ContainerApps("Container Apps")
        az_rest = [DatabaseForPostgresqlServers("Postgres Flexible Server"), KeyVaults("Key Vault")]

    dev >> portal
    dev >> copilot
    portal >> Edge(label="claim PR") >> repo
    copilot >> Edge(label="claim PR") >> repo
    portal >> Edge(label="creates") >> app_repo
    app_repo >> Edge(label="GitHub OIDC") >> registry
    repo >> Edge(label="merged") >> argo
    argo >> Edge(label="claims") >> policy >> Edge(label="admitted") >> xp
    xp >> status
    xp >> Edge(lhead="cluster_AWS, us-east-1") >> aws_app
    xp >> Edge(lhead="cluster_GCP, us-east1") >> gcp_app
    xp >> Edge(lhead="cluster_Azure, eastus2") >> az_app
    aws_app >> aws_rest
    gcp_app >> gcp_rest
    az_app >> az_rest
    registry >> Edge(style="dashed", label="signature checked") >> policy


with Diagram(
    "Keyless identity: no long-lived cloud credential anywhere",
    filename="docs/identity",
    outformat="png",
    graph_attr=GRAPH,
    show=False,
    direction="LR",
):
    with Cluster("Control plane  ·  K3s"):
        providers = crossplane("Crossplane providers\nprojected service account tokens\nfixed names (ADR-0011)")
        portal = backstage("Backstage")

    with Cluster("K3s OIDC issuer  ·  bootstrap/aws/oidc-issuer"):
        bucket = S3("private S3 bucket\ndiscovery + JWKS")
        cdn = CloudFront("CloudFront + OAC\npublic issuer URL")
        bucket >> cdn

    with Cluster("AWS"):
        aws_role = IAMRole("idp-crossplane-provider-aws\nAssumeRoleWithWebIdentity\npermissions boundary")
    with Cluster("Azure"):
        uami = ManagedIdentities("user-assigned identity\nfederated credentials\nexact subject")
    with Cluster("GCP"):
        wif = Iam("Workload Identity pool\nimpersonates the provider\nservice account")

    providers >> Edge(label="token signed by K3s") >> cdn
    cdn >> Edge(label="trust") >> aws_role
    cdn >> Edge(label="trust") >> uami
    cdn >> Edge(label="trust") >> wif

    with Cluster("GitHub"):
        gitops_app = Github("idp-platform-gitops App\nidp-platform only\nclaim pull requests")
        scaffolder_app = Github("idp-platform-scaffolder App\norg idp-platform-apps\ncreates repositories")
        actions = GithubActions("scaffolded repo CI\nGitHub OIDC, main only")

    portal >> Edge(label="1 hour installation tokens") >> [gitops_app, scaffolder_app]

    with Cluster("AWS  ·  bootstrap/aws/ci-publish"):
        ci_role = IAMRole("idp-ci-publish\nimmutable org-ID subject\nno delete")
        ecr_public = ECR("ECR Public\nidp-platform-apps/*")

    actions >> Edge(label="OIDC token") >> ci_role >> Edge(label="push") >> ecr_public


with Diagram(
    "Phase 6: repository, pipeline, infrastructure, catalog entry",
    filename="docs/scaffolding",
    outformat="png",
    graph_attr=GRAPH,
    show=False,
    direction="LR",
):
    dev = Users("Developer")
    portal = backstage("Backstage\nservice template\ndeploy template")

    with Cluster("GitHub org  ·  idp-platform-apps"):
        app_repo = Github("<team>.<name>\nbranch protection\nCODEOWNERS, ci.yml")
        ci = GithubActions("guardrails ci.yml\n+ publish job\nlinux/amd64 + arm64")

    with Cluster("GitHub  ·  jordann6/idp-platform"):
        pr = Github("claim + Component\nreviewed pull request")

    ecr_public = ECR("ECR Public\npublic.ecr.aws/<alias>/\nidp-platform-apps/<team>.<name>")

    with Cluster("Control plane"):
        argo = ArgoCD("Argo CD")
        xp = crossplane("Crossplane\nWebService XR")

    with Cluster("Team's cloud (from the team Group)"):
        runtime = [Fargate("ECS Fargate"), Run("Cloud Run"), ContainerApps("Container Apps")]

    dev >> Edge(label="1. service") >> portal
    portal >> Edge(label="2. create repo\n(scaffolder App)") >> app_repo
    portal >> Edge(label="3. open PR on base image\n(gitops App)") >> pr
    app_repo >> Edge(label="push to main") >> ci
    ci >> Edge(label="4. publish by OIDC\ndigest in job summary") >> ecr_public
    pr >> Edge(label="merge") >> argo >> xp >> runtime
    dev >> Edge(style="dashed", label="5. deploy each built digest\n(reviewed PR every time)") >> portal
    ecr_public >> Edge(style="dashed", label="pulled through each cloud's cache") >> runtime[0]
    ecr_public >> Edge(style="dashed") >> runtime[1]
    ecr_public >> Edge(style="dashed") >> runtime[2]
