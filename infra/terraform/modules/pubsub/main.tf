terraform {
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 6.0"
    }
  }
}

resource "google_pubsub_topic" "booking_events" {
  project = var.project_id
  name    = var.booking_topic_name
}

resource "google_pubsub_topic" "booking_events_dlq" {
  project = var.project_id
  name    = var.dlq_topic_name
}

resource "google_pubsub_subscription" "fulfillment" {
  project              = var.project_id
  name                 = var.fulfillment_subscription_name
  topic                = google_pubsub_topic.booking_events.id
  ack_deadline_seconds = var.ack_deadline_seconds

  dead_letter_policy {
    dead_letter_topic     = google_pubsub_topic.booking_events_dlq.id
    max_delivery_attempts = var.max_delivery_attempts
  }

  retry_policy {
    minimum_backoff = "10s"
    maximum_backoff = "60s"
  }
}

resource "google_pubsub_subscription" "audit" {
  project              = var.project_id
  name                 = var.audit_subscription_name
  topic                = google_pubsub_topic.booking_events.id
  ack_deadline_seconds = var.ack_deadline_seconds
}
