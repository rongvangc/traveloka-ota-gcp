output "queue_name" {
  description = "Name of the Cloud Tasks booking expiry queue."
  value       = google_cloud_tasks_queue.booking_expiry.name
}

output "queue_id" {
  description = "Resource ID of the Cloud Tasks booking expiry queue."
  value       = google_cloud_tasks_queue.booking_expiry.id
}

output "scheduler_job_name" {
  description = "Name of the Cloud Scheduler reconciliation job."
  value       = google_cloud_scheduler_job.booking_reconcile.name
}

output "scheduler_job_id" {
  description = "Resource ID of the Cloud Scheduler reconciliation job."
  value       = google_cloud_scheduler_job.booking_reconcile.id
}
