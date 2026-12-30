# Test environment — isolated GCP project & state on floci-gcp (ephemeral, easy to rebuild).
project_id   = "ota-test"
region       = "us-central1"
zone         = "us-central1-a"
kms_location = "us-central1"
access_token = "floci"

use_floci_endpoints = true
floci_endpoint      = "http://localhost:4588"
enable_gke          = true

# floci-gcp 0.16.0 quirks (flip to true when targeting real GCP).
enable_firestore_resource = false
enable_iam_bindings       = true
enable_kms_iam_bindings   = false
enable_sink_bucket_iam    = true

# Sandbox/test supplier API keys.
hotel_supplier_api_key  = "test-hotel-supplier-key"
flight_supplier_api_key = "test-flight-supplier-key"

reconcile_target_url = "http://booking-service:3002/internal/reconcile"
