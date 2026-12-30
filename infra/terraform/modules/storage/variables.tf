variable "project_id" {
  description = "GCP project ID."
  type        = string
}

variable "location" {
  description = "Bucket location (e.g., US or us-central1)."
  type        = string
  default     = "US"
}

variable "voucher_bucket_name" {
  description = "GCS bucket name for signed e-ticket vouchers."
  type        = string
  default     = "ota-vouchers"
}

variable "audit_bucket_name" {
  description = "GCS bucket name for Cloud Logging audit sink exports."
  type        = string
  default     = "ota-audit-logs"
}

variable "force_destroy" {
  description = "Allow Terraform to delete non-empty buckets during destroy (recommended true for local/lab)."
  type        = bool
  default     = true
}
