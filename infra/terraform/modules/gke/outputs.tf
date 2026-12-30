output "cluster_name" {
  description = "Name of the provisioned GKE cluster (null when enable_gke is false)."
  value       = try(google_container_cluster.primary[0].name, null)
}

output "cluster_id" {
  description = "Resource ID of the provisioned GKE cluster (null when enable_gke is false)."
  value       = try(google_container_cluster.primary[0].id, null)
}

output "endpoint" {
  description = "Kubernetes API server endpoint (null when enable_gke is false)."
  value       = try(google_container_cluster.primary[0].endpoint, null)
}

output "ca_certificate" {
  description = "Base64-encoded cluster CA certificate (null when enable_gke is false)."
  value       = try(google_container_cluster.primary[0].master_auth[0].cluster_ca_certificate, null)
  sensitive   = false
}
