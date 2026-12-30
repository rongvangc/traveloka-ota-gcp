variable "project_id" {
  description = "GCP project ID."
  type        = string
  default     = "floci-local"
}

variable "region" {
  description = "Default GCP region."
  type        = string
  default     = "us-central1"
}

variable "zone" {
  description = "Default GCP zone."
  type        = string
  default     = "us-central1-a"
}

variable "kms_location" {
  description = "Cloud KMS keyring location (us-central1 matches @ota/shared kms.ts config.location)."
  type        = string
  default     = "us-central1"
}

variable "storage_location" {
  description = "GCS bucket location."
  type        = string
  default     = "US"
}

variable "access_token" {
  description = "Dummy bearer token accepted by floci-gcp (IAM authorization disabled by default)."
  type        = string
  default     = "floci"
  sensitive   = true
}

variable "use_floci_endpoints" {
  description = "Route provider requests to local floci-gcp custom endpoints."
  type        = bool
  default     = true
}

variable "floci_endpoint" {
  description = "Base URL of the floci-gcp emulator (without trailing slash)."
  type        = string
  default     = "http://localhost:4588"
}

variable "container_custom_endpoint" {
  description = "Optional explicit override for GKE container endpoint (defaults to <floci_endpoint>/container/)."
  type        = string
  default     = null
}

variable "enable_gke" {
  description = "Whether to create the GKE cluster (true locally, false in fast CI without docker.sock)."
  type        = bool
  default     = true
}

variable "enable_firestore_resource" {
  description = "Whether to create google_firestore_database via REST Admin API (floci-gcp 0.16.0 is gRPC-only)."
  type        = bool
  default     = false
}

variable "enable_iam_bindings" {
  description = "Whether to manage IAM policy bindings on resources and project."
  type        = bool
  default     = true
}

variable "enable_kms_iam_bindings" {
  description = "Whether to manage KMS CryptoKey IAM bindings (false on floci-gcp 0.16.0 where KMS :getIamPolicy returns 404)."
  type        = bool
  default     = true
}

variable "enable_sink_bucket_iam" {
  description = "Whether to grant the Cloud Logging sink writer identity roles/storage.objectCreator on ota-audit-logs."
  type        = bool
  default     = true
}

variable "hotel_supplier_api_key" {
  description = "Initial dev secret value for hotel-supplier-api-key (must match mock-suppliers)."
  type        = string
  sensitive   = true
}

variable "flight_supplier_api_key" {
  description = "Initial dev secret value for flight-supplier-api-key (must match mock-suppliers)."
  type        = string
  sensitive   = true
}

variable "reconcile_target_url" {
  description = "HTTP endpoint targeted by Cloud Scheduler booking reconciliation job."
  type        = string
  default     = "http://booking-service:3002/internal/reconcile"
}
