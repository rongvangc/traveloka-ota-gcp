output "booking_topic_name" {
  description = "Name of the primary booking events topic."
  value       = google_pubsub_topic.booking_events.name
}

output "booking_topic_id" {
  description = "Full resource ID of the primary booking events topic."
  value       = google_pubsub_topic.booking_events.id
}

output "dlq_topic_name" {
  description = "Name of the dead-letter topic."
  value       = google_pubsub_topic.booking_events_dlq.name
}

output "dlq_topic_id" {
  description = "Full resource ID of the dead-letter topic."
  value       = google_pubsub_topic.booking_events_dlq.id
}

output "fulfillment_subscription_name" {
  description = "Name of the fulfillment Pub/Sub subscription."
  value       = google_pubsub_subscription.fulfillment.name
}

output "fulfillment_subscription_id" {
  description = "Full resource ID of the fulfillment Pub/Sub subscription."
  value       = google_pubsub_subscription.fulfillment.id
}

output "audit_subscription_name" {
  description = "Name of the audit fan-out Pub/Sub subscription."
  value       = google_pubsub_subscription.audit.name
}

output "audit_subscription_id" {
  description = "Full resource ID of the audit fan-out Pub/Sub subscription."
  value       = google_pubsub_subscription.audit.id
}
