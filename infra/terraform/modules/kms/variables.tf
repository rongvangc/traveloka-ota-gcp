variable "project_id" {
  description = "GCP project ID."
  type        = string
}

variable "location" {
  description = "Cloud KMS keyring location (defaults to us-central1 to match @ota/shared kms.ts config.location)."
  type        = string
  default     = "us-central1"
}

variable "key_ring_name" {
  description = "Name of the Cloud KMS keyring."
  type        = string
  default     = "ota-keyring"
}

variable "pii_key_name" {
  description = "Symmetric CryptoKey name for guest PII encryption."
  type        = string
  default     = "ota-pii-key"
}

variable "sign_key_name" {
  description = "Asymmetric signing CryptoKey name for e-ticket voucher signatures."
  type        = string
  default     = "ota-voucher-sign-key"
}
