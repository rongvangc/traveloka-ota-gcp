terraform {
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 6.0"
    }
  }
}

# Note: floci-gcp 0.16.0 serves Firestore over gRPC only and returns HTTP 404 on
# REST Admin/Document endpoints (see docs/floci-compatibility.md). Set
# enable_firestore_resource = false on floci-gcp 0.16.0 if REST Admin CRUD is
# unsupported; keep true on real GCP.
resource "google_firestore_database" "default" {
  count = var.enable_firestore_resource ? 1 : 0

  project                 = var.project_id
  name                    = var.database_name
  location_id             = var.location_id
  type                    = "FIRESTORE_NATIVE"
  delete_protection_state = "DELETE_PROTECTION_DISABLED"
  deletion_policy         = "DELETE"
}
