output "hotel_secret_id" {
  description = "Secret ID for the hotel supplier API key."
  value       = google_secret_manager_secret.hotel_supplier_api_key.secret_id
}

output "hotel_secret_name" {
  description = "Full resource name for the hotel supplier API key secret."
  value       = google_secret_manager_secret.hotel_supplier_api_key.name
}

output "flight_secret_id" {
  description = "Secret ID for the flight supplier API key."
  value       = google_secret_manager_secret.flight_supplier_api_key.secret_id
}

output "flight_secret_name" {
  description = "Full resource name for the flight supplier API key secret."
  value       = google_secret_manager_secret.flight_supplier_api_key.name
}
