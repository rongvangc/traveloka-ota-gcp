variable "project_id" {
  description = "GCP project ID."
  type        = string
}

variable "location" {
  description = "Region for Cloud Tasks queue and Cloud Scheduler job."
  type        = string
  default     = "us-central1"
}

variable "queue_name" {
  description = "Cloud Tasks queue name for delayed booking expiration."
  type        = string
  default     = "booking-expiry-queue"
}

variable "scheduler_job_name" {
  description = "Cloud Scheduler job name for periodic booking reconciliation."
  type        = string
  default     = "booking-reconcile-job"
}

variable "reconcile_schedule" {
  description = "Cron schedule for booking reconciliation."
  type        = string
  default     = "*/5 * * * *"
}

variable "time_zone" {
  description = "Time zone for Cloud Scheduler cron evaluation."
  type        = string
  default     = "UTC"
}

variable "reconcile_target_url" {
  description = "HTTP target URL for booking-service reconciliation endpoint."
  type        = string
  default     = "http://booking-service:3002/internal/reconcile"
}
