terraform {
  required_providers {
    google = {
      source                = "hashicorp/google"
      version               = "~> 6.0"
      configuration_aliases = [google.pubsub_sub_iam]
    }
  }
}

resource "google_service_account" "search" {
  project      = var.project_id
  account_id   = "search-sa"
  display_name = "OTA Search Service"
}

resource "google_service_account" "booking" {
  project      = var.project_id
  account_id   = "booking-sa"
  display_name = "OTA Booking Service"
}

resource "google_service_account" "fulfillment" {
  project      = var.project_id
  account_id   = "fulfillment-sa"
  display_name = "OTA Fulfillment Service"
}

# --- search-sa least-privilege bindings ---
resource "google_secret_manager_secret_iam_member" "search_hotel_secret" {
  count = var.enable_iam_bindings ? 1 : 0

  project   = var.project_id
  secret_id = var.hotel_secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.search.email}"
}

resource "google_secret_manager_secret_iam_member" "search_flight_secret" {
  count = var.enable_iam_bindings ? 1 : 0

  project   = var.project_id
  secret_id = var.flight_secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.search.email}"
}

resource "google_project_iam_member" "search_firestore" {
  count = var.enable_iam_bindings ? 1 : 0

  project = var.project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:${google_service_account.search.email}"
}

# --- booking-sa least-privilege bindings ---
resource "google_secret_manager_secret_iam_member" "booking_hotel_secret" {
  count = var.enable_iam_bindings ? 1 : 0

  project   = var.project_id
  secret_id = var.hotel_secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.booking.email}"
}

resource "google_secret_manager_secret_iam_member" "booking_flight_secret" {
  count = var.enable_iam_bindings ? 1 : 0

  project   = var.project_id
  secret_id = var.flight_secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.booking.email}"
}

resource "google_project_iam_member" "booking_firestore" {
  count = var.enable_iam_bindings ? 1 : 0

  project = var.project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:${google_service_account.booking.email}"
}

resource "google_kms_crypto_key_iam_member" "booking_pii_kms" {
  count = var.enable_iam_bindings && var.enable_kms_iam_bindings ? 1 : 0

  crypto_key_id = var.pii_key_id
  role          = "roles/cloudkms.cryptoKeyEncrypterDecrypter"
  member        = "serviceAccount:${google_service_account.booking.email}"
}

resource "google_pubsub_topic_iam_member" "booking_publisher" {
  count = var.enable_iam_bindings ? 1 : 0

  project = var.project_id
  topic   = var.booking_topic_id
  role    = "roles/pubsub.publisher"
  member  = "serviceAccount:${google_service_account.booking.email}"
}

resource "google_project_iam_member" "booking_tasks_enqueuer" {
  count = var.enable_iam_bindings ? 1 : 0

  project = var.project_id
  role    = "roles/cloudtasks.enqueuer"
  member  = "serviceAccount:${google_service_account.booking.email}"
}

# --- fulfillment-sa least-privilege bindings ---
resource "google_project_iam_member" "fulfillment_firestore" {
  count = var.enable_iam_bindings ? 1 : 0

  project = var.project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:${google_service_account.fulfillment.email}"
}

resource "google_pubsub_subscription_iam_member" "fulfillment_subscriber" {
  provider = google.pubsub_sub_iam
  count    = var.enable_iam_bindings ? 1 : 0

  project      = var.project_id
  subscription = var.fulfillment_subscription_id
  role         = "roles/pubsub.subscriber"
  member       = "serviceAccount:${google_service_account.fulfillment.email}"
}

resource "google_kms_crypto_key_iam_member" "fulfillment_voucher_signer" {
  count = var.enable_iam_bindings && var.enable_kms_iam_bindings ? 1 : 0

  crypto_key_id = var.sign_key_id
  role          = "roles/cloudkms.signerVerifier"
  member        = "serviceAccount:${google_service_account.fulfillment.email}"
}

resource "google_storage_bucket_iam_member" "fulfillment_vouchers_admin" {
  count = var.enable_iam_bindings ? 1 : 0

  bucket = var.voucher_bucket_name
  role   = "roles/storage.objectAdmin"
  member = "serviceAccount:${google_service_account.fulfillment.email}"
}

resource "google_project_iam_member" "fulfillment_log_writer" {
  count = var.enable_iam_bindings ? 1 : 0

  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.fulfillment.email}"
}

# Allows fulfillment-sa to invoke IAM Credentials signBlob for V4 signed GCS URLs.
resource "google_service_account_iam_member" "fulfillment_token_creator" {
  count = var.enable_iam_bindings ? 1 : 0

  service_account_id = google_service_account.fulfillment.name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = "serviceAccount:${google_service_account.fulfillment.email}"
}
