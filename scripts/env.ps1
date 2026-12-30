# Dot-source this script in Windows PowerShell 5.1:
#   . .\scripts\env.ps1

$env:CLOUDSDK_CORE_PROJECT = "floci-local"
$env:CLOUDSDK_AUTH_ACCESS_TOKEN = "floci"

$env:CLOUDSDK_API_ENDPOINT_OVERRIDES_STORAGE = "http://localhost:4588/"
$env:CLOUDSDK_API_ENDPOINT_OVERRIDES_PUBSUB = "http://localhost:4588/"
$env:CLOUDSDK_API_ENDPOINT_OVERRIDES_SECRETMANAGER = "http://localhost:4588/"
$env:CLOUDSDK_API_ENDPOINT_OVERRIDES_IAM = "http://localhost:4588/"
$env:CLOUDSDK_API_ENDPOINT_OVERRIDES_CLOUDKMS = "http://localhost:4588/"
# Path mode works across gcloud (Python), PowerShell 5.1 (.NET), and curl.exe on Windows.
# http://container.localhost:4588/ fails DNS resolution in Windows PowerShell 5.1 and gcloud (Errno 11001)
# without an explicit hosts entry, though curl.exe / RFC 6761-aware clients can still use it.
$env:CLOUDSDK_API_ENDPOINT_OVERRIDES_CONTAINER = "http://localhost:4588/container/"
$env:CLOUDSDK_API_ENDPOINT_OVERRIDES_CLOUDTASKS = "http://localhost:4588/"
$env:CLOUDSDK_API_ENDPOINT_OVERRIDES_CLOUDSCHEDULER = "http://localhost:4588/"
$env:CLOUDSDK_API_ENDPOINT_OVERRIDES_LOGGING = "http://localhost:4588/"

# Common SDK emulator variables (verified against floci-gcp 0.16.0 in docs/floci-compatibility.md)
$env:GOOGLE_CLOUD_PROJECT = "floci-local"
$env:FLOCI_ENDPOINT = "http://localhost:4588"
$env:FIRESTORE_EMULATOR_HOST = "localhost:4588"
$env:PUBSUB_EMULATOR_HOST = "localhost:4588"

Write-Host "Configured floci-gcp environment for project '$($env:CLOUDSDK_CORE_PROJECT)' at $($env:FLOCI_ENDPOINT)" -ForegroundColor Cyan
