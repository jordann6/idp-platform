output "client_id" {
  description = "Managed identity client ID for the ClusterProviderConfig."
  value       = azurerm_user_assigned_identity.provider.client_id
}

output "tenant_id" {
  description = "Entra tenant ID for the ClusterProviderConfig."
  value       = azurerm_user_assigned_identity.provider.tenant_id
}

output "webservice_runtime_identity_id" {
  description = "Resource ID of the web service runtime identity, attached to every container app (ADR-0022)."
  value       = azurerm_user_assigned_identity.webservice_runtime.id
}

output "webservice_runtime_principal_id" {
  description = "Principal ID of the web service runtime identity, granted AcrPull by bootstrap/azure/apps."
  value       = azurerm_user_assigned_identity.webservice_runtime.principal_id
}

output "subscription_id" {
  description = "Subscription ID for the ClusterProviderConfig."
  value       = var.subscription_id
}

output "key_vault_id" {
  description = "The platform Key Vault every Database Composition writes its connection secret into (ADR-0029)."
  value       = azurerm_key_vault.platform.id
}

output "key_vault_uri" {
  description = "Data plane URI of the platform Key Vault, for Container App secret references."
  value       = azurerm_key_vault.platform.vault_uri
}

output "app_identities_resource_group" {
  description = "Resource group that holds the per-app identities WebService Compositions create (ADR-0029)."
  value       = azurerm_resource_group.app_identities.name
}

output "release_checker_client_id" {
  description = "Client ID of the release readiness checker's identity (ADR-0022 amendment of 2026-12-24)."
  value       = azurerm_user_assigned_identity.release_checker.client_id
}

output "app_cleaner_client_id" {
  description = "Client ID of the app cleaner's identity (ADR-0022 amendment of 2026-12-26)."
  value       = azurerm_user_assigned_identity.app_cleaner.client_id
}
