variable "project_id" {
  description = "GCP project ID."
  type        = string
}

variable "hotel_secret_id" {
  description = "Secret Manager ID for the hotel supplier API key."
  type        = string
  default     = "hotel-supplier-api-key"
}

variable "flight_secret_id" {
  description = "Secret Manager ID for the flight supplier API key."
  type        = string
  default     = "flight-supplier-api-key"
}

variable "hotel_supplier_api_key" {
  description = "Initial secret value for hotel-supplier-api-key."
  type        = string
  sensitive   = true
}

variable "flight_supplier_api_key" {
  description = "Initial secret value for flight-supplier-api-key."
  type        = string
  sensitive   = true
}
