variable "project_id" {
  description = "GCP project ID."
  type        = string
}

variable "cluster_name" {
  description = "Name of the GKE cluster."
  type        = string
  default     = "ota-gke-cluster"
}

variable "location" {
  description = "Region or zone for the GKE cluster."
  type        = string
}

variable "enable_gke" {
  description = "Whether to provision the GKE cluster (set false in fast CI without docker.sock)."
  type        = bool
  default     = true
}

variable "initial_node_count" {
  description = "Initial number of nodes in the default node pool."
  type        = number
  default     = 1
}

variable "deletion_protection" {
  description = "Whether to protect the GKE cluster from deletion (false for ephemeral local/lab clusters)."
  type        = bool
  default     = false
}

variable "network" {
  description = "Optional VPC network name or self-link."
  type        = string
  default     = null
}

variable "subnetwork" {
  description = "Optional VPC subnetwork name or self-link."
  type        = string
  default     = null
}
