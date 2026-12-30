terraform {
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 6.0"
    }
  }
}

resource "google_cloud_tasks_queue" "booking_expiry" {
  project  = var.project_id
  name     = var.queue_name
  location = var.location
}

resource "google_cloud_scheduler_job" "booking_reconcile" {
  project     = var.project_id
  name        = var.scheduler_job_name
  region      = var.location
  description = "Periodically sweeps expired PENDING_PAYMENT OTA bookings"
  schedule    = var.reconcile_schedule
  time_zone   = var.time_zone

  http_target {
    http_method = "POST"
    uri         = var.reconcile_target_url
    headers = {
      "Content-Type" = "application/json"
    }
  }
}
