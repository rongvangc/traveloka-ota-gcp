terraform {
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 6.0"
    }
  }
}

resource "google_secret_manager_secret" "hotel_supplier_api_key" {
  project   = var.project_id
  secret_id = var.hotel_secret_id

  replication {
    auto {}
  }
}

resource "google_secret_manager_secret_version" "hotel_supplier_api_key" {
  secret      = google_secret_manager_secret.hotel_supplier_api_key.id
  secret_data = var.hotel_supplier_api_key
}

resource "google_secret_manager_secret" "flight_supplier_api_key" {
  project   = var.project_id
  secret_id = var.flight_secret_id

  replication {
    auto {}
  }
}

resource "google_secret_manager_secret_version" "flight_supplier_api_key" {
  secret      = google_secret_manager_secret.flight_supplier_api_key.id
  secret_data = var.flight_supplier_api_key
}
