output "voucher_bucket_name" {
  description = "Name of the e-ticket vouchers GCS bucket."
  value       = google_storage_bucket.vouchers.name
}

output "voucher_bucket_url" {
  description = "gs:// URL of the e-ticket vouchers GCS bucket."
  value       = google_storage_bucket.vouchers.url
}

output "voucher_bucket_self_link" {
  description = "Self-link of the e-ticket vouchers GCS bucket."
  value       = google_storage_bucket.vouchers.self_link
}

output "audit_bucket_name" {
  description = "Name of the audit log archive GCS bucket."
  value       = google_storage_bucket.audit_logs.name
}

output "audit_bucket_url" {
  description = "gs:// URL of the audit log archive GCS bucket."
  value       = google_storage_bucket.audit_logs.url
}

output "audit_bucket_self_link" {
  description = "Self-link of the audit log archive GCS bucket."
  value       = google_storage_bucket.audit_logs.self_link
}
