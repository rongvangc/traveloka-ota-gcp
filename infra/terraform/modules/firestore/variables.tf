variable "project_id" {
  description = "GCP project ID."
  type        = string
}

variable "location_id" {
  description = "Firestore database location ID."
  type        = string
  default     = "us-central1"
}

variable "database_name" {
  description = "Firestore database ID."
  type        = string
  default     = "(default)"
}

variable "enable_firestore_resource" {
  description = "Whether to manage the Firestore database resource via Terraform REST API."
  type        = bool
  default     = true
}
