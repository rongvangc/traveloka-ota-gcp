output "database_name" {
  description = "Name of the managed Firestore database (null when enable_firestore_resource is false)."
  value       = try(google_firestore_database.default[0].name, null)
}

output "database_id" {
  description = "Resource ID of the managed Firestore database (null when enable_firestore_resource is false)."
  value       = try(google_firestore_database.default[0].id, null)
}
