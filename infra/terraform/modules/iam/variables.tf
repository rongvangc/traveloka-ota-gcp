variable "project_id" {
  description = "GCP project ID."
  type        = string
}

variable "voucher_bucket_name" {
  description = "GCS bucket name for e-ticket vouchers."
  type        = string
}

variable "booking_topic_id" {
  description = "Resource ID or name of the primary booking-events Pub/Sub topic."
  type        = string
}

variable "fulfillment_subscription_id" {
  description = "Resource ID or name of the fulfillment Pub/Sub subscription."
  type        = string
}

variable "hotel_secret_id" {
  description = "Secret Manager ID for the hotel supplier API key."
  type        = string
}

variable "flight_secret_id" {
  description = "Secret Manager ID for the flight supplier API key."
  type        = string
}

variable "pii_key_id" {
  description = "Cloud KMS CryptoKey resource ID for guest PII encryption."
  type        = string
}

variable "sign_key_id" {
  description = "Cloud KMS CryptoKey resource ID for voucher signing."
  type        = string
}

variable "enable_iam_bindings" {
  description = "Whether to attach least-privilege IAM policy bindings."
  type        = bool
  default     = true
}

variable "enable_kms_iam_bindings" {
  description = "Whether to attach KMS CryptoKey IAM bindings (floci-gcp 0.16.0 returns HTTP 404 on KMS :getIamPolicy)."
  type        = bool
  default     = true
}
