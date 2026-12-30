terraform {
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 6.0"
    }
  }
}

resource "google_storage_bucket" "vouchers" {
  project                     = var.project_id
  name                        = var.voucher_bucket_name
  location                    = var.location
  uniform_bucket_level_access = true
  force_destroy               = var.force_destroy

  versioning {
    enabled = true
  }
}

resource "google_storage_bucket" "audit_logs" {
  project                     = var.project_id
  name                        = var.audit_bucket_name
  location                    = var.location
  uniform_bucket_level_access = true
  force_destroy               = var.force_destroy
}
