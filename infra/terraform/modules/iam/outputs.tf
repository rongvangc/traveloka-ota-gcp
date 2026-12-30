output "service_accounts" {
  description = "Map of OTA service account emails."
  value = {
    search      = google_service_account.search.email
    booking     = google_service_account.booking.email
    fulfillment = google_service_account.fulfillment.email
  }
}

output "search_sa_email" {
  description = "Email of search-sa."
  value       = google_service_account.search.email
}

output "booking_sa_email" {
  description = "Email of booking-sa."
  value       = google_service_account.booking.email
}

output "fulfillment_sa_email" {
  description = "Email of fulfillment-sa."
  value       = google_service_account.fulfillment.email
}
