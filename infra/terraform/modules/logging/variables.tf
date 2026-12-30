variable "project_id" {
  description = "GCP project ID."
  type        = string
}

variable "sink_name" {
  description = "Name of the Cloud Logging project sink."
  type        = string
  default     = "ota-booking-audit-sink"
}

variable "audit_bucket_name" {
  description = "Destination GCS bucket name for exported audit logs."
  type        = string
}

variable "log_filter" {
  description = "Cloud Logging filter matching OTA booking audit entries."
  type        = string
  default     = "logName:\"ota-booking-audit\""
}

variable "enable_sink_bucket_iam" {
  description = "Grant the sink writer identity roles/storage.objectCreator on the audit bucket."
  type        = bool
  default     = true
}
