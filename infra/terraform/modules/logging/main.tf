terraform {
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 6.0"
    }
  }
}

resource "google_logging_project_sink" "audit" {
  project                = var.project_id
  name                   = var.sink_name
  destination            = "storage.googleapis.com/${var.audit_bucket_name}"
  filter                 = var.log_filter
  unique_writer_identity = true
}

resource "google_storage_bucket_iam_member" "audit_sink_writer" {
  count = var.enable_sink_bucket_iam ? 1 : 0

  bucket = var.audit_bucket_name
  role   = "roles/storage.objectCreator"
  member = google_logging_project_sink.audit.writer_identity
}
