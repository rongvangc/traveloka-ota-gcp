variable "project_id" {
  description = "GCP project ID."
  type        = string
}

variable "booking_topic_name" {
  description = "Primary Pub/Sub topic for booking lifecycle events."
  type        = string
  default     = "booking-events"
}

variable "dlq_topic_name" {
  description = "Dead-letter Pub/Sub topic for failed fulfillment events."
  type        = string
  default     = "booking-events-dlq"
}

variable "fulfillment_subscription_name" {
  description = "Subscription consumed by fulfillment-service."
  type        = string
  default     = "booking-events-fulfillment"
}

variable "audit_subscription_name" {
  description = "Fan-out subscription for audit inspection."
  type        = string
  default     = "booking-events-audit"
}

variable "ack_deadline_seconds" {
  description = "Ack deadline in seconds for Pub/Sub subscriptions."
  type        = number
  default     = 20
}

variable "max_delivery_attempts" {
  description = "Maximum delivery attempts before forwarding to the DLQ topic."
  type        = number
  default     = 5
}
