module "gke" {
  source = "../../modules/gke"

  project_id          = var.project_id
  cluster_name        = "ota-gke-test"
  location            = var.region
  enable_gke          = var.enable_gke
  initial_node_count  = 1
  deletion_protection = false
}

module "storage" {
  source = "../../modules/storage"

  project_id          = var.project_id
  location            = var.storage_location
  voucher_bucket_name = "ota-vouchers-test"
  audit_bucket_name   = "ota-audit-logs-test"
  force_destroy       = true
}

module "pubsub" {
  source = "../../modules/pubsub"

  project_id                    = var.project_id
  booking_topic_name            = "booking-events"
  dlq_topic_name                = "booking-events-dlq"
  fulfillment_subscription_name = "booking-events-fulfillment"
  audit_subscription_name       = "booking-events-audit"
  max_delivery_attempts         = 5
}

module "firestore" {
  source = "../../modules/firestore"

  project_id                = var.project_id
  location_id               = var.region
  database_name             = "(default)"
  enable_firestore_resource = var.enable_firestore_resource
}

module "secrets" {
  source = "../../modules/secrets"

  project_id              = var.project_id
  hotel_secret_id         = "hotel-supplier-api-key"
  flight_secret_id        = "flight-supplier-api-key"
  hotel_supplier_api_key  = var.hotel_supplier_api_key
  flight_supplier_api_key = var.flight_supplier_api_key
}

module "kms" {
  source = "../../modules/kms"

  project_id    = var.project_id
  location      = var.kms_location
  key_ring_name = "ota-keyring"
  pii_key_name  = "ota-pii-key"
  sign_key_name = "ota-voucher-sign-key"
}

module "iam" {
  source = "../../modules/iam"
  providers = {
    google                = google
    google.pubsub_sub_iam = google.pubsub_sub_iam
  }

  project_id                  = var.project_id
  voucher_bucket_name         = module.storage.voucher_bucket_name
  booking_topic_id            = module.pubsub.booking_topic_id
  fulfillment_subscription_id = module.pubsub.fulfillment_subscription_id
  hotel_secret_id             = module.secrets.hotel_secret_id
  flight_secret_id            = module.secrets.flight_secret_id
  pii_key_id                  = module.kms.pii_key_id
  sign_key_id                 = module.kms.sign_key_id
  enable_iam_bindings         = var.enable_iam_bindings
  enable_kms_iam_bindings     = var.enable_kms_iam_bindings
}

module "tasks_scheduler" {
  source = "../../modules/tasks-scheduler"

  project_id           = var.project_id
  location             = var.region
  queue_name           = "booking-expiry-queue"
  scheduler_job_name   = "booking-reconcile-job"
  reconcile_schedule   = "*/5 * * * *"
  reconcile_target_url = var.reconcile_target_url
}

module "logging" {
  source = "../../modules/logging"

  project_id             = var.project_id
  sink_name              = "ota-booking-audit-sink"
  audit_bucket_name      = module.storage.audit_bucket_name
  log_filter             = "logName:\"ota-booking-audit\""
  enable_sink_bucket_iam = var.enable_sink_bucket_iam
}
