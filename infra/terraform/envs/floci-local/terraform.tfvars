project_id   = "floci-local"
region       = "us-central1"
zone         = "us-central1-a"
kms_location = "us-central1"
access_token = "floci"

use_floci_endpoints = true
floci_endpoint      = "http://localhost:4588"
enable_gke          = true

# floci-gcp 0.16.0 serves Firestore via gRPC only; REST /databases returns HTTP 404.
# Flip to true during live probe or when targeting real GCP.
enable_firestore_resource = false

enable_iam_bindings = true
# floci-gcp 0.16.0 does not implement KMS CryptoKey :getIamPolicy/:setIamPolicy (returns HTTP 404).
enable_kms_iam_bindings = false
enable_sink_bucket_iam  = true

# Dev/emulator supplier API keys matching services/mock-suppliers defaults.
hotel_supplier_api_key  = "dev-hotel-supplier-key"
flight_supplier_api_key = "dev-flight-supplier-key"

reconcile_target_url = "http://booking-service:3002/internal/reconcile"
