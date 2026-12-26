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
    graph_attr={**GRAPH, "compound": "true", "nodesep": "0.9", "ranksep": "1.4", "splines": "spline"},
    show=False,
    direction="TB",
):
    with Cluster("Control plane  ·  K3s", graph_attr={"margin": "60"}):
        providers = crossplane("Crossplane providers\nprojected tokens\nfixed names\n(ADR-0011)")
        checkers = Deploy("release checkers\nAWS and Azure\nread only")
        portal = backstage("Backstage")

    with Cluster("K3s OIDC issuer  ·  bootstrap/aws/oidc-issuer"):
        bucket = S3("private S3 bucket\ndiscovery + JWKS")
        cdn = CloudFront("CloudFront + OAC\npublic issuer URL")
        bucket >> cdn

    with Cluster("AWS  ·  trusts the K3s issuer", graph_attr={"margin": "60"}):
        aws_role = IAMRole("provider role\npermissions boundary")
        aws_checker = IAMRole("release checker role\nreads ECS deployments")
    with Cluster("Azure  ·  trusts the K3s issuer", graph_attr={"margin": "30"}):
        uami = ManagedIdentities("provider identity\nexact subject")
        az_checker = ManagedIdentities("release checker identity\nreads Container Apps")
    with Cluster("GCP  ·  trusts the K3s issuer", graph_attr={"margin": "30"}):
        wif = Iam("Workload Identity pool\nimpersonates the\nprovider account")

    providers >> Edge(label="token signed by K3s") >> cdn
    checkers >> cdn
    cdn >> Edge(label="trusted by", lhead="cluster_AWS  \u00b7  trusts the K3s issuer") >> aws_role
    cdn >> Edge(label="trusted by", lhead="cluster_Azure  \u00b7  trusts the K3s issuer") >> uami
    cdn >> Edge(label="trusted by", lhead="cluster_GCP  \u00b7  trusts the K3s issuer") >> wif

    with Cluster("Made per app by the Compositions, each reads only its own secret", graph_attr={"margin": "30"}):
        app_aws = IAMRole("ECS execution role")
        app_az = ManagedIdentities("Container App identity")
        app_gcp = Iam("Cloud Run\nservice account")

    providers >> Edge(
        style="dashed",
        label="create",
        lhead="cluster_Made per app by the Compositions, each reads only its own secret",
    ) >> app_az

    with Cluster("GitHub Apps  ·  1 hour installation tokens", graph_attr={"margin": "30"}):
        gitops_app = Github("gitops App\nidp-platform only")
        scaffolder_app = Github("scaffolder App\norg idp-platform-apps")
        copilot_app = Github("copilot App\nclaim pull requests")

    copilot = Bedrock("copilot\non Amazon Bedrock")
    portal >> [gitops_app, scaffolder_app]
    copilot >> copilot_app

    with Cluster("GitHub Actions  ·  OIDC", graph_attr={"margin": "30"}):
        actions = GithubActions("service repo CI\nmain only\ncosign keyless")
        platform_ci = GithubActions("idp-platform CI")
        ttl = GithubActions("session-ttl\nhourly check")

    with Cluster("AWS  ·  trusts GitHub OIDC", graph_attr={"margin": "60"}):
        ci_role = IAMRole("idp-ci-publish\norg ID subject\nno delete")
        pull_role = IAMRole("idp-ci-pull\nregistry login only")
        ttl_role = IAMRole("ttl-check role\ndescribe only")

    ecr_public = ECR("ECR Public\nidp-platform-apps/*")

    actions >> ci_role >> Edge(label="push") >> ecr_public
    platform_ci >> pull_role
    ttl >> ttl_role


with Diagram(
    "Service template: repository, pipeline, infrastructure, catalog entry",
    filename="docs/scaffolding",
    outformat="png",
    graph_attr={**GRAPH, "compound": "true", "nodesep": "0.9", "ranksep": "2.0", "splines": "spline"},
    show=False,
    direction="LR",
):
    dev = Users("Developer\nhas a Database already")
    portal = backstage("Backstage\nservice template\ndeploy template")

    with Cluster("GitHub org  ·  idp-platform-apps", graph_attr={"margin": "30"}):
        app_repo = Github("<team>.<name>\nbranch protection\nCODEOWNERS, ci.yml")
        ci = GithubActions("guardrails, Postgres tests\namd64 + arm64 build\nrelease gate, SBOM, sign")

    with Cluster("GitHub  ·  jordann6/idp-platform", graph_attr={"margin": "30"}):
        pr = Github("claim + Component\npull request, checks")

    ecr_public = ECR("ECR Public\nidp-platform-apps/\n<team>.<name>")

    with Cluster("Control plane", graph_attr={"margin": "30"}):
        argo = ArgoCD("Argo CD")
        policy = kyverno("Kyverno\nadmission")
        xp = crossplane("Crossplane\nWebService XR")

    with Cluster("Team's cloud (from the team Group)", graph_attr={"margin": "30"}):
        aws_run = Fargate("ECS Fargate")
        gcp_run = Run("Cloud Run")
        az_run = ContainerApps("Container Apps")

    dev >> Edge(label="1. service\n5. deploy a digest") >> portal
    portal >> Edge(label="2. create repo\n(scaffolder App)") >> app_repo
    portal >> Edge(label="3. claim on the base image\n(gitops App)") >> pr
    app_repo >> ci
    ci >> Edge(label="4. publish by OIDC") >> ecr_public
    pr >> Edge(label="merge") >> argo >> policy >> xp
    xp >> Edge(lhead="cluster_Team's cloud (from the team Group)") >> gcp_run
    ecr_public >> Edge(style="dashed", label="signature checked") >> policy
    ecr_public >> Edge(
        style="dashed",
        label="pulled through the cloud's cache",
        lhead="cluster_Team's cloud (from the team Group)",
    ) >> aws_run
