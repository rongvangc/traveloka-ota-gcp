terraform {
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 6.0"
    }
  }
}

resource "google_container_cluster" "primary" {
  count = var.enable_gke ? 1 : 0

  project             = var.project_id
  name                = var.cluster_name
  location            = var.location
  initial_node_count  = var.initial_node_count
  deletion_protection = var.deletion_protection

  network    = var.network
  subnetwork = var.subnetwork
}
