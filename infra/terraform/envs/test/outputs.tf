output "gke_cluster_name" {
  description = "Name of the provisioned GKE cluster."
  value       = module.gke.cluster_name
}

output "gke_endpoint" {
  description = "Kubernetes API server endpoint."
  value       = module.gke.endpoint
}

output "gke_ca_certificate" {
  description = "Base64-encoded CA certificate for the GKE cluster."
  value       = module.gke.ca_certificate
}

output "voucher_bucket" {
  description = "GCS bucket storing signed e-ticket vouchers."
  value       = module.storage.voucher_bucket_name
}

output "audit_bucket" {
  description = "GCS bucket storing Cloud Logging audit sink exports."
  value       = module.storage.audit_bucket_name
}

output "booking_topic" {
  description = "Primary Pub/Sub topic for booking events."
  value       = module.pubsub.booking_topic_name
}

output "dlq_topic" {
  description = "Dead-letter Pub/Sub topic for failed fulfillment messages."
  value       = module.pubsub.dlq_topic_name
}

output "fulfillment_subscription" {
  description = "Pub/Sub subscription consumed by fulfillment-service."
  value       = module.pubsub.fulfillment_subscription_name
}

output "kms_pii_key_id" {
  description = "Cloud KMS symmetric CryptoKey ID used for guest PII encryption."
  value       = module.kms.pii_key_id
}

output "kms_sign_key_id" {
  description = "Cloud KMS asymmetric CryptoKey ID used for voucher signing."
  value       = module.kms.sign_key_id
}

output "service_accounts" {
  description = "Map of service account emails for search, booking, and fulfillment services."
  value       = module.iam.service_accounts
}
