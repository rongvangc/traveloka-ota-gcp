output "key_ring_id" {
  description = "Resource ID of the Cloud KMS keyring."
  value       = google_kms_key_ring.ota.id
}

output "key_ring_name" {
  description = "Name of the Cloud KMS keyring."
  value       = google_kms_key_ring.ota.name
}

output "pii_key_id" {
  description = "Resource ID of the symmetric PII encryption CryptoKey."
  value       = google_kms_crypto_key.pii.id
}

output "sign_key_id" {
  description = "Resource ID of the asymmetric voucher signing CryptoKey."
  value       = google_kms_crypto_key.voucher_sign.id
}
