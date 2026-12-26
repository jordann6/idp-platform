data "azurerm_subscription" "current" {}

data "terraform_remote_state" "issuer" {
  backend = "s3"

  config = {
    bucket = "tf-backend-jord-projs"
    key    = "idp-platform/bootstrap/aws/oidc-issuer.tfstate"
    region = "us-east-1"
  }
}

data "terraform_remote_state" "network" {
  backend = "s3"

  config = {
    bucket = "tf-backend-jord-projs"
    key    = "idp-platform/bootstrap/azure/network.tfstate"
    region = "us-east-1"
  }
}

locals {
  network    = data.terraform_remote_state.network.outputs
  issuer_url = data.terraform_remote_state.issuer.outputs.issuer_url

  tags = {
    Project     = "idp-platform"
    Environment = "bootstrap"
    Owner       = var.owner
    ManagedBy   = "terraform"
    CostCenter  = var.cost_center
  }
}

resource "azurerm_resource_group" "identity" {
  name     = "rg-idp-platform-identity"
  location = var.location
  tags     = local.tags
}

# Azure side of ADR-0001. A user-assigned managed identity, not an app
# registration, so no client secret can ever be issued for it.
resource "azurerm_user_assigned_identity" "provider" {
  name                = "id-idp-crossplane-provider-azure"
  resource_group_name = azurerm_resource_group.identity.name
  location            = azurerm_resource_group.identity.location
  tags                = local.tags
}

# Exact subject match only (ADR-0011): one credential per provider service
# account, which is why every provider gets a fixed name.
resource "azurerm_federated_identity_credential" "provider" {
  for_each = toset(var.provider_service_accounts)

  name                      = "k3s-${each.value}"
  user_assigned_identity_id = azurerm_user_assigned_identity.provider.id
  issuer                    = local.issuer_url
  subject                   = "system:serviceaccount:${var.crossplane_namespace}:${each.value}"
  audience                  = ["api://AzureADTokenExchange"]
}

# Phase 0: resource group lifecycle only, for the verification ResourceGroup.
# Phase 3 adds what the Azure Compositions manage as its own reviewed diff.
resource "azurerm_role_definition" "phase0" {
  name        = "idp-crossplane-provider-azure-phase0"
  scope       = data.azurerm_subscription.current.id
  description = "Phase 0 verification permissions for the idp-platform Crossplane Azure provider."

  permissions {
    actions = [
      "Microsoft.Resources/subscriptions/read",
      "Microsoft.Resources/subscriptions/resourceGroups/read",
      "Microsoft.Resources/subscriptions/resourceGroups/write",
      "Microsoft.Resources/subscriptions/resourceGroups/delete",
    ]
    not_actions = []
  }

  assignable_scopes = [data.azurerm_subscription.current.id]
}

resource "azurerm_role_assignment" "phase0" {
  scope              = data.azurerm_subscription.current.id
  role_definition_id = azurerm_role_definition.phase0.role_definition_resource_id
  principal_id       = azurerm_user_assigned_identity.provider.principal_id
  principal_type     = "ServicePrincipal"
}

# Phase 3: exactly what xdatabase-azure needs, as two roles so no single grant
# spans both groups (ADR-0021). Azure RBAC cannot condition a create on a name
# prefix or a request tag the way the AWS role does (ADR-0014), so the
# resource group is the boundary: the identity can manage Flexible Servers
# only inside the data group, and has no network write anywhere.
resource "azurerm_role_definition" "postgres" {
  name        = "idp-crossplane-provider-azure-postgres"
  scope       = local.network.data_resource_group_id
  description = "Postgres Flexible Server lifecycle for the idp-platform Crossplane Azure provider, data resource group only."

  permissions {
    actions = [
      "Microsoft.DBforPostgreSQL/flexibleServers/read",
      "Microsoft.DBforPostgreSQL/flexibleServers/write",
      "Microsoft.DBforPostgreSQL/flexibleServers/delete",
      "Microsoft.DBforPostgreSQL/flexibleServers/databases/read",
      "Microsoft.DBforPostgreSQL/flexibleServers/databases/write",
      "Microsoft.DBforPostgreSQL/flexibleServers/databases/delete",
    ]
    not_actions = []
  }

  assignable_scopes = [local.network.data_resource_group_id]
}

resource "azurerm_role_assignment" "postgres" {
  scope              = local.network.data_resource_group_id
  role_definition_id = azurerm_role_definition.postgres.role_definition_resource_id
  principal_id       = azurerm_user_assigned_identity.provider.principal_id
  principal_type     = "ServicePrincipal"
}

# Creating a server with private access is a linked authorization: ARM also
# checks join on the delegated subnet and on the private DNS zone. Read and
# join only, assigned on those two resources, not on their resource group.
resource "azurerm_role_definition" "network_join" {
  name        = "idp-crossplane-provider-azure-network-join"
  scope       = local.network.network_resource_group_id
  description = "Join the shared Postgres subnet and private DNS zone for the idp-platform Crossplane Azure provider."

  permissions {
    actions = [
      "Microsoft.Network/virtualNetworks/subnets/read",
      "Microsoft.Network/virtualNetworks/subnets/join/action",
      "Microsoft.Network/privateDnsZones/read",
      "Microsoft.Network/privateDnsZones/join/action",
    ]
    not_actions = []
  }

  # Custom roles accept only management group, subscription, or resource
  # group assignable scopes, so the role is defined on the network group and
  # assigned below on the two resources alone.
  assignable_scopes = [local.network.network_resource_group_id]
}

resource "azurerm_role_assignment" "network_join" {
  for_each = {
    subnet   = local.network.postgres_subnet_id
    dns_zone = local.network.private_dns_zone_id
  }

  scope              = each.value
  role_definition_id = azurerm_role_definition.network_join.role_definition_resource_id
  principal_id       = azurerm_user_assigned_identity.provider.principal_id
  principal_type     = "ServicePrincipal"
}

# Phase 4 (ADR-0022): what xwebservice-azure needs, on the apps group only.
# Container app lifecycle, plus read and join on the shared environment,
# which is a linked authorization when an app is created in it. No
# environment write: the environment is Terraform's (bootstrap/azure/apps).
# listSecrets is read by the provider on every observe of a container app.
resource "azurerm_role_definition" "containerapps" {
  name        = "idp-crossplane-provider-azure-containerapps"
  scope       = local.network.apps_resource_group_id
  description = "Container Apps lifecycle for the idp-platform Crossplane Azure provider, apps resource group only."

  permissions {
    actions = [
      "Microsoft.App/containerApps/read",
      "Microsoft.App/containerApps/write",
      "Microsoft.App/containerApps/delete",
      "Microsoft.App/containerApps/listSecrets/action",
      "Microsoft.App/containerApps/revisions/read",
      "Microsoft.App/managedEnvironments/read",
      "Microsoft.App/managedEnvironments/join/action",
    ]
    not_actions = []
  }

  assignable_scopes = [local.network.apps_resource_group_id]
}

resource "azurerm_role_assignment" "containerapps" {
  scope              = local.network.apps_resource_group_id
  role_definition_id = azurerm_role_definition.containerapps.role_definition_resource_id
  principal_id       = azurerm_user_assigned_identity.provider.principal_id
  principal_type     = "ServicePrincipal"
}

# The identity every WebService runs as and pulls its image with. It holds no
# role here; bootstrap/azure/apps grants it AcrPull on the per-session cache
# and nothing else, so a web service can reach no Azure API. The GCP
# counterpart is idp-webservice-runtime in bootstrap/gcp/web.
resource "azurerm_user_assigned_identity" "webservice_runtime" {
  name                = "id-idp-webservice-runtime"
  resource_group_name = azurerm_resource_group.identity.name
  location            = local.network.location
  tags                = local.tags
}

# Attaching a user-assigned identity to a container app is authorized as
# assign on that identity, the Azure counterpart of iam:PassRole on AWS and
# actAs on GCP. Granted on the runtime identity alone, not on its group, so
# the provider cannot attach its own identity or any other to a workload.
resource "azurerm_role_definition" "assign_runtime_identity" {
  name        = "idp-crossplane-provider-azure-assign-runtime"
  scope       = azurerm_resource_group.identity.id
  description = "Attach the web service runtime identity to container apps, for the idp-platform Crossplane Azure provider."

  permissions {
    actions = [
      "Microsoft.ManagedIdentity/userAssignedIdentities/read",
      "Microsoft.ManagedIdentity/userAssignedIdentities/assign/action",
    ]
    not_actions = []
  }

  assignable_scopes = [azurerm_resource_group.identity.id]
}

resource "azurerm_role_assignment" "assign_runtime_identity" {
  scope              = azurerm_user_assigned_identity.webservice_runtime.id
  role_definition_id = azurerm_role_definition.assign_runtime_identity.role_definition_resource_id
  principal_id       = azurerm_user_assigned_identity.provider.principal_id
  principal_type     = "ServicePrincipal"
}

# ADR-0029 decision 2: one Key Vault for the environment, in RBAC mode, that
# every Database Composition writes its connection secret into. Microsoft
# prefers a vault per application, but a vault per claim would need a
# globally unique name per claim, held for days by soft delete after every
# teardown. Purge protection stays off and retention at the 7 day minimum so
# a deleted claim's secret name can be purged and reused (ADR-0010 names).
# The name carries a hash of the subscription, never the ID itself.
#
# Public network access stays on. Crossplane writes secret values through the
# data plane from the EC2 control plane, whose egress address changes every
# session (ADR-0027), and Container Apps reads through the AzureKeyVault
# service tag from the apps subnet. RBAC is the gate, with no access policy
# and no shared key. A private endpoint would also need its DNS zone and a
# standing charge, and would still leave the control plane outside.
#trivy:ignore:AZU-0013
#trivy:ignore:AZU-0016
resource "azurerm_key_vault" "platform" {
  #checkov:skip=CKV_AZURE_42:Soft delete is always on; purge protection is off so deleted claims' secret names can be reused (ADR-0029).
  #checkov:skip=CKV_AZURE_110:Purge protection off by design, see above (ADR-0029).
  #checkov:skip=CKV_AZURE_109:No IP firewall; the control plane's egress address changes per session (ADR-0027). RBAC is the gate.
  #checkov:skip=CKV_AZURE_189:Public network access needed by the off-Azure control plane, see above (ADR-0029).
  #checkov:skip=CKV2_AZURE_32:No private endpoint, see above (ADR-0029).
  name                          = "kv-idp-${substr(sha256(data.azurerm_subscription.current.subscription_id), 0, 8)}"
  resource_group_name           = azurerm_resource_group.identity.name
  location                      = local.network.location
  tenant_id                     = data.azurerm_subscription.current.tenant_id
  sku_name                      = "standard"
  rbac_authorization_enabled    = true
  purge_protection_enabled      = false
  soft_delete_retention_days    = 7
  public_network_access_enabled = true
  tags                          = local.tags
}

data "azurerm_role_definition" "kv_secrets_user" {
  name = "Key Vault Secrets User"
}

# GuidEquals in an ABAC condition takes the bare GUID, as in Microsoft's
# delegation examples. The data source's role_definition_id is the full
# /providers/Microsoft.Authorization/roleDefinitions/<guid> path, which would
# make the condition invalid or never match.
locals {
  kv_secrets_user_guid = basename(data.azurerm_role_definition.kv_secrets_user.role_definition_id)
}

# The provider writes, versions, deletes, and purges secrets in this vault
# only. It cannot read keys or certificates, or change the vault itself.
resource "azurerm_role_assignment" "provider_kv_secrets" {
  scope = azurerm_key_vault.platform.id
  # By name, like the identity group assignments below: Azure stores the
  # definition ID with a /subscriptions/<id> prefix, and the unscoped ID from
  # the data source then forces a replace on every plan.
  role_definition_name = "Key Vault Secrets Officer"
  principal_id         = azurerm_user_assigned_identity.provider.principal_id
  principal_type       = "ServicePrincipal"
}

# ADR-0029 decision 1: each WebService composes its own identity and a read
# grant on its own secret. The provider may create or delete role assignments
# on this vault (and so on secrets below it) only for Key Vault Secrets User
# and only for service principals, through a delegation condition. It cannot
# grant itself or anyone else Secrets Officer, or any role elsewhere.
resource "azurerm_role_assignment" "provider_kv_grant_secrets_user" {
  scope                = azurerm_key_vault.platform.id
  role_definition_name = "Role Based Access Control Administrator"
  principal_id         = azurerm_user_assigned_identity.provider.principal_id
  principal_type       = "ServicePrincipal"
  condition_version    = "2.0"
  condition            = <<-COND
    (
     (
      !(ActionMatches{'Microsoft.Authorization/roleAssignments/write'})
     )
     OR
     (
      @Request[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${local.kv_secrets_user_guid}}
      AND
      @Request[Microsoft.Authorization/roleAssignments:PrincipalType] ForAnyOfAnyValues:StringEqualsIgnoreCase {'ServicePrincipal'}
     )
    )
    AND
    (
     (
      !(ActionMatches{'Microsoft.Authorization/roleAssignments/delete'})
     )
     OR
     (
      @Resource[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${local.kv_secrets_user_guid}}
     )
    )
  COND
}

# Per-app identities live in their own group, so the provider's create,
# delete, and assign rights cover only identities it composed, never its own
# (rg-idp-platform-identity) or the shared runtime identity.
resource "azurerm_resource_group" "app_identities" {
  name     = "rg-idp-platform-app-identities"
  location = local.network.location
  tags     = local.tags
}

resource "azurerm_role_assignment" "provider_app_identities_contributor" {
  scope                = azurerm_resource_group.app_identities.id
  role_definition_name = "Managed Identity Contributor"
  principal_id         = azurerm_user_assigned_identity.provider.principal_id
  principal_type       = "ServicePrincipal"
}

# Attaching an identity to a container app is assign on that identity
# (above), granted here on the per-app group only.
resource "azurerm_role_assignment" "provider_app_identities_operator" {
  scope                = azurerm_resource_group.app_identities.id
  role_definition_name = "Managed Identity Operator"
  principal_id         = azurerm_user_assigned_identity.provider.principal_id
  principal_type       = "ServicePrincipal"
}

# ADR-0022 amendment of 2026-12-24: the release readiness checker's own
# identity. It holds one action, read on container apps in the apps group.
# That read returns no secret value, which needs listSecrets, and the checker
# cannot use the provider's identity, which can write.
resource "azurerm_user_assigned_identity" "release_checker" {
  name                = "id-idp-azure-release-checker"
  resource_group_name = azurerm_resource_group.identity.name
  location            = azurerm_resource_group.identity.location
  tags                = local.tags
}

resource "azurerm_federated_identity_credential" "release_checker" {
  name                      = "k3s-azure-release-checker"
  user_assigned_identity_id = azurerm_user_assigned_identity.release_checker.id
  issuer                    = local.issuer_url
  subject                   = "system:serviceaccount:azure-release-checker:azure-release-checker"
  audience                  = ["api://AzureADTokenExchange"]
}

resource "azurerm_role_definition" "release_checker" {
  name        = "idp-azure-release-checker"
  scope       = local.network.apps_resource_group_id
  description = "Read container apps in the apps resource group, for the idp-platform release readiness checker."

  permissions {
    actions     = ["Microsoft.App/containerApps/read"]
    not_actions = []
  }

  assignable_scopes = [local.network.apps_resource_group_id]
}

resource "azurerm_role_assignment" "release_checker" {
  scope              = local.network.apps_resource_group_id
  role_definition_id = azurerm_role_definition.release_checker.role_definition_resource_id
  principal_id       = azurerm_user_assigned_identity.release_checker.principal_id
  principal_type     = "ServicePrincipal"
}

# ADR-0022 amendment of 2026-12-26: the app cleaner's own identity. It can read
# and delete container apps in the apps group, and cannot create or change one.
# Azure cannot limit the delete to failed apps, so that limit is in the
# cleaner's code (platform/azure-app-cleaner).
resource "azurerm_user_assigned_identity" "app_cleaner" {
  name                = "id-idp-azure-app-cleaner"
  resource_group_name = azurerm_resource_group.identity.name
  location            = azurerm_resource_group.identity.location
  tags                = local.tags
}

resource "azurerm_federated_identity_credential" "app_cleaner" {
  name                      = "k3s-azure-app-cleaner"
  user_assigned_identity_id = azurerm_user_assigned_identity.app_cleaner.id
  issuer                    = local.issuer_url
  subject                   = "system:serviceaccount:azure-app-cleaner:azure-app-cleaner"
  audience                  = ["api://AzureADTokenExchange"]
}

resource "azurerm_role_definition" "app_cleaner" {
  name        = "idp-azure-app-cleaner"
  scope       = local.network.apps_resource_group_id
  description = "Read and delete container apps in the apps resource group, for the idp-platform app cleaner."

  permissions {
    actions     = ["Microsoft.App/containerApps/read", "Microsoft.App/containerApps/delete"]
    not_actions = []
  }

  assignable_scopes = [local.network.apps_resource_group_id]
}

resource "azurerm_role_assignment" "app_cleaner" {
  scope              = local.network.apps_resource_group_id
  role_definition_id = azurerm_role_definition.app_cleaner.role_definition_resource_id
  principal_id       = azurerm_user_assigned_identity.app_cleaner.principal_id
  principal_type     = "ServicePrincipal"
}
