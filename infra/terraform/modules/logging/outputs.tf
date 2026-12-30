output "sink_name" {
  description = "Name of the Cloud Logging audit sink."
  value       = google_logging_project_sink.audit.name
}

output "sink_id" {
  description = "Resource ID of the Cloud Logging audit sink."
  value       = google_logging_project_sink.audit.id
}

output "writer_identity" {
  description = "Service account writer identity assigned to the log sink."
  value       = google_logging_project_sink.audit.writer_identity
}
