terraform {
  required_version = ">= 1.6.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 6.0"
    }
  }
}

provider "google" {
  project      = var.project_id
  region       = var.region
  zone         = var.zone
  access_token = var.access_token

  # Disable request batching against the local emulator for clear per-resource calls/errors.
  batching {
    enable_batching = false
  }

  # Custom endpoints verified live against floci-gcp 0.16.0 and hashicorp/google v6.50.0.
  # Path mode (/container/) avoids Windows DNS failures on container.localhost.
  # Note: hashicorp/google v6.50.0 appends v1/ or v2/ internally on iam, resource_manager, container, and logging.
  storage_custom_endpoint                = var.use_floci_endpoints ? "${var.floci_endpoint}/storage/v1/" : null
  pubsub_custom_endpoint                 = var.use_floci_endpoints ? "${var.floci_endpoint}/v1/" : null
  firestore_custom_endpoint              = var.use_floci_endpoints ? "${var.floci_endpoint}/v1/" : null
  secret_manager_custom_endpoint         = var.use_floci_endpoints ? "${var.floci_endpoint}/v1/" : null
  kms_custom_endpoint                    = var.use_floci_endpoints ? "${var.floci_endpoint}/v1/" : null
  iam_custom_endpoint                    = var.use_floci_endpoints ? "${var.floci_endpoint}/" : null
  iam_credentials_custom_endpoint        = var.use_floci_endpoints ? "${var.floci_endpoint}/v1/" : null
  cloud_resource_manager_custom_endpoint = var.use_floci_endpoints ? "${var.floci_endpoint}/v1/" : null
  resource_manager_custom_endpoint       = var.use_floci_endpoints ? "${var.floci_endpoint}/" : null
  container_custom_endpoint              = var.use_floci_endpoints ? coalesce(var.container_custom_endpoint, "${var.floci_endpoint}/container/") : null
  cloud_tasks_custom_endpoint            = var.use_floci_endpoints ? "${var.floci_endpoint}/v2/" : null
  cloud_scheduler_custom_endpoint        = var.use_floci_endpoints ? "${var.floci_endpoint}/v1/" : null
  logging_custom_endpoint                = var.use_floci_endpoints ? "${var.floci_endpoint}/" : null
}

# Workaround for hashicorp/google v6.50.0 quirk: google_pubsub_subscription_iam_member
# appends "v1/" onto pubsub_custom_endpoint, whereas google_pubsub_topic/subscription do not.
provider "google" {
  alias        = "pubsub_sub_iam"
  project      = var.project_id
  region       = var.region
  zone         = var.zone
  access_token = var.access_token

  pubsub_custom_endpoint = var.use_floci_endpoints ? "${var.floci_endpoint}/" : null
}
