# Idempotently provisions all floci-gcp resources required for Compose-only mode.
# Windows PowerShell 5.1 compatible.

param(
    [string]$FlociUrl = "http://localhost:4588",
    [string]$ProjectId = "floci-local",
    [string]$Location = "us-central1",
    [string]$HotelSupplierKey = "",
    [string]$FlightSupplierKey = "",
    [string]$AuthToken = ""
)

$ErrorActionPreference = "Stop"

$FlociUrl = $FlociUrl.TrimEnd("/")
if (-not $HotelSupplierKey) {
    $HotelSupplierKey = if ($env:HOTEL_SUPPLIER_KEY) { $env:HOTEL_SUPPLIER_KEY } else { "dev-hotel-supplier-key" }
}
if (-not $FlightSupplierKey) {
    $FlightSupplierKey = if ($env:FLIGHT_SUPPLIER_KEY) { $env:FLIGHT_SUPPLIER_KEY } else { "dev-flight-supplier-key" }
}
if (-not $AuthToken) {
    $AuthToken = if ($env:CLOUDSDK_AUTH_ACCESS_TOKEN) { $env:CLOUDSDK_AUTH_ACCESS_TOKEN } else { "floci" }
}

function Invoke-FlociApi {
    param(
        [Parameter(Mandatory = $true)][string]$Method,
        [Parameter(Mandatory = $true)][string]$Url,
        [object]$Body = $null,
        [int]$TimeoutSec = 20
    )

    $params = @{
        Method          = $Method
        Uri             = $Url
        Headers         = @{ Authorization = "Bearer $AuthToken" }
        UseBasicParsing = $true
        TimeoutSec      = $TimeoutSec
    }
    if ($null -ne $Body) {
        $json = if ($Body -is [string]) { $Body } else { $Body | ConvertTo-Json -Depth 15 -Compress }
        $params["Body"] = [System.Text.Encoding]::UTF8.GetBytes($json)
        $params["ContentType"] = "application/json"
    }

    try {
        $resp = Invoke-WebRequest @params
        $raw = $resp.Content
        $parsed = $null
        if ($raw) {
            try { $parsed = $raw | ConvertFrom-Json } catch { $parsed = $null }
        }
        return [PSCustomObject]@{
            Ok         = $true
            StatusCode = [int]$resp.StatusCode
            Raw        = $raw
            Json       = $parsed
        }
    } catch {
        $statusCode = 0
        $raw = $_.Exception.Message
        if ($_.Exception.Response) {
            try {
                $statusCode = [int]$_.Exception.Response.StatusCode
                $stream = $_.Exception.Response.GetResponseStream()
                if ($stream) {
                    $reader = New-Object System.IO.StreamReader($stream)
                    $raw = $reader.ReadToEnd()
                    $reader.Close()
                }
            } catch {}
        }
        $parsed = $null
        if ($raw) {
            try { $parsed = $raw | ConvertFrom-Json } catch { $parsed = $null }
        }
        return [PSCustomObject]@{
            Ok         = $false
            StatusCode = $statusCode
            Raw        = $raw
            Json       = $parsed
        }
    }
}

function Write-ResourceStatus {
    param(
        [string]$Kind,
        [string]$Name,
        [string]$State,
        [string]$Detail = ""
    )
    $color = switch ($State) {
        "CREATED" { "Green" }
        "UPDATED" { "Yellow" }
        "EXISTS"  { "Cyan" }
        default   { "Red" }
    }
    $suffix = if ($Detail) { " ($Detail)" } else { "" }
    Write-Host ("[{0}] {1}: {2}{3}" -f $State, $Kind, $Name, $suffix) -ForegroundColor $color
}

function Ensure-Bucket {
    param([string]$BucketName)
    $resp = Invoke-FlociApi -Method POST -Url "$FlociUrl/storage/v1/b?project=$ProjectId" -Body @{
        name     = $BucketName
        location = "US"
    }
    if ($resp.Ok) {
        Write-ResourceStatus -Kind "GCS Bucket" -Name $BucketName -State "CREATED"
    } elseif ($resp.StatusCode -eq 409) {
        Write-ResourceStatus -Kind "GCS Bucket" -Name $BucketName -State "EXISTS"
    } else {
        throw "Failed to create GCS bucket '$BucketName': HTTP $($resp.StatusCode) $($resp.Raw)"
    }
}

function Ensure-PubSubTopic {
    param([string]$TopicName)
    $resp = Invoke-FlociApi -Method PUT -Url "$FlociUrl/v1/projects/$ProjectId/topics/$TopicName" -Body @{}
    if ($resp.Ok) {
        Write-ResourceStatus -Kind "Pub/Sub Topic" -Name $TopicName -State "CREATED"
    } elseif ($resp.StatusCode -eq 409) {
        Write-ResourceStatus -Kind "Pub/Sub Topic" -Name $TopicName -State "EXISTS"
    } else {
        throw "Failed to create Pub/Sub topic '$TopicName': HTTP $($resp.StatusCode) $($resp.Raw)"
    }
}

function Ensure-PubSubSubscription {
    param(
        [string]$SubName,
        [string]$TopicName,
        [string]$DeadLetterTopic = "",
        [int]$MaxDeliveryAttempts = 5,
        [int]$AckDeadlineSeconds = 10
    )
    $body = @{
        topic              = "projects/$ProjectId/topics/$TopicName"
        ackDeadlineSeconds = $AckDeadlineSeconds
    }
    if ($DeadLetterTopic) {
        $body["deadLetterPolicy"] = @{
            deadLetterTopic     = "projects/$ProjectId/topics/$DeadLetterTopic"
            maxDeliveryAttempts = $MaxDeliveryAttempts
        }
        $body["retryPolicy"] = @{
            minimumBackoff = "10s"
            maximumBackoff = "60s"
        }
    }

    $resp = Invoke-FlociApi -Method PUT -Url "$FlociUrl/v1/projects/$ProjectId/subscriptions/$SubName" -Body $body
    if ($resp.Ok) {
        $detail = if ($DeadLetterTopic) { "dlq=$DeadLetterTopic, maxDeliveryAttempts=$MaxDeliveryAttempts" } else { "" }
        Write-ResourceStatus -Kind "Pub/Sub Sub" -Name $SubName -State "CREATED" -Detail $detail
    } elseif ($resp.StatusCode -eq 409) {
        $existing = Invoke-FlociApi -Method GET -Url "$FlociUrl/v1/projects/$ProjectId/subscriptions/$SubName"
        $detail = if ($existing.Ok -and $existing.Json.deadLetterPolicy) { "dlq=$($existing.Json.deadLetterPolicy.deadLetterTopic)" } else { "" }
        Write-ResourceStatus -Kind "Pub/Sub Sub" -Name $SubName -State "EXISTS" -Detail $detail
    } else {
        throw "Failed to create Pub/Sub subscription '$SubName': HTTP $($resp.StatusCode) $($resp.Raw)"
    }
}

function Ensure-Secret {
    param(
        [string]$SecretId,
        [string]$SecretValue
    )
    $create = Invoke-FlociApi -Method POST -Url "$FlociUrl/v1/projects/$ProjectId/secrets?secretId=$SecretId" -Body @{
        replication = @{ automatic = @{} }
    }
    $secretState = "CREATED"
    if (-not $create.Ok) {
        if ($create.StatusCode -eq 409) {
            $secretState = "EXISTS"
        } else {
            throw "Failed to create secret '$SecretId': HTTP $($create.StatusCode) $($create.Raw)"
        }
    }

    $needsVersion = $true
    if ($secretState -eq "EXISTS") {
        $acc = Invoke-FlociApi -Method GET -Url "$FlociUrl/v1/projects/$ProjectId/secrets/$SecretId/versions/latest:access"
        if ($acc.Ok -and $acc.Json.payload -and $acc.Json.payload.data) {
            $current = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($acc.Json.payload.data))
            if ($current -eq $SecretValue) {
                $needsVersion = $false
            }
        }
    }

    if ($needsVersion) {
        $b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($SecretValue))
        $addVer = Invoke-FlociApi -Method POST -Url "$FlociUrl/v1/projects/$ProjectId/secrets/$SecretId`:addVersion" -Body @{
            payload = @{ data = $b64 }
        }
        if (-not $addVer.Ok) {
            throw "Failed to add version for secret '$SecretId': HTTP $($addVer.StatusCode) $($addVer.Raw)"
        }
        $state = if ($secretState -eq "CREATED") { "CREATED" } else { "UPDATED" }
        Write-ResourceStatus -Kind "Secret" -Name $SecretId -State $state -Detail "version added"
    } else {
        Write-ResourceStatus -Kind "Secret" -Name $SecretId -State "EXISTS" -Detail "latest version up to date"
    }
}

function Ensure-KmsKeyRing {
    param([string]$KeyRingId)
    $resp = Invoke-FlociApi -Method POST -Url "$FlociUrl/v1/projects/$ProjectId/locations/$Location/keyRings?keyRingId=$KeyRingId" -Body @{}
    if ($resp.Ok) {
        Write-ResourceStatus -Kind "KMS KeyRing" -Name $KeyRingId -State "CREATED"
    } elseif ($resp.StatusCode -eq 409) {
        Write-ResourceStatus -Kind "KMS KeyRing" -Name $KeyRingId -State "EXISTS"
    } else {
        throw "Failed to create KMS keyRing '$KeyRingId': HTTP $($resp.StatusCode) $($resp.Raw)"
    }
}

function Ensure-KmsCryptoKey {
    param(
        [string]$KeyRingId,
        [string]$CryptoKeyId,
        [hashtable]$Spec
    )
    $url = "$FlociUrl/v1/projects/$ProjectId/locations/$Location/keyRings/$KeyRingId/cryptoKeys?cryptoKeyId=$CryptoKeyId"
    $resp = Invoke-FlociApi -Method POST -Url $url -Body $Spec
    if ($resp.Ok) {
        Write-ResourceStatus -Kind "KMS Key" -Name "$KeyRingId/$CryptoKeyId" -State "CREATED" -Detail $Spec.purpose
    } elseif ($resp.StatusCode -eq 409) {
        Write-ResourceStatus -Kind "KMS Key" -Name "$KeyRingId/$CryptoKeyId" -State "EXISTS" -Detail $Spec.purpose
    } else {
        throw "Failed to create KMS cryptoKey '$KeyRingId/$CryptoKeyId': HTTP $($resp.StatusCode) $($resp.Raw)"
    }
}

function Ensure-ServiceAccount {
    param(
        [string]$AccountId,
        [string]$DisplayName
    )
    $resp = Invoke-FlociApi -Method POST -Url "$FlociUrl/v1/projects/$ProjectId/serviceAccounts" -Body @{
        accountId      = $AccountId
        serviceAccount = @{ displayName = $DisplayName }
    }
    if ($resp.Ok) {
        Write-ResourceStatus -Kind "IAM SA" -Name "$AccountId@$ProjectId.iam.gserviceaccount.com" -State "CREATED"
    } elseif ($resp.StatusCode -eq 409) {
        Write-ResourceStatus -Kind "IAM SA" -Name "$AccountId@$ProjectId.iam.gserviceaccount.com" -State "EXISTS"
    } else {
        throw "Failed to create IAM service account '$AccountId': HTTP $($resp.StatusCode) $($resp.Raw)"
    }
}

function Ensure-TasksQueue {
    param([string]$QueueName)
    $resp = Invoke-FlociApi -Method POST -Url "$FlociUrl/v2/projects/$ProjectId/locations/$Location/queues" -Body @{
        name = "projects/$ProjectId/locations/$Location/queues/$QueueName"
    }
    if ($resp.Ok) {
        Write-ResourceStatus -Kind "Cloud Tasks Queue" -Name $QueueName -State "CREATED"
    } elseif ($resp.StatusCode -eq 409) {
        Write-ResourceStatus -Kind "Cloud Tasks Queue" -Name $QueueName -State "EXISTS"
    } else {
        throw "Failed to create Cloud Tasks queue '$QueueName': HTTP $($resp.StatusCode) $($resp.Raw)"
    }
}

function Ensure-LogSink {
    param(
        [string]$SinkName,
        [string]$AuditBucket,
        [string]$Filter
    )
    $resp = Invoke-FlociApi -Method POST -Url "$FlociUrl/v2/projects/$ProjectId/sinks" -Body @{
        name        = $SinkName
        destination = "storage.googleapis.com/$AuditBucket"
        filter      = $Filter
    }
    if ($resp.Ok) {
        Write-ResourceStatus -Kind "Logging Sink" -Name $SinkName -State "CREATED" -Detail "-> $AuditBucket"
    } elseif ($resp.StatusCode -eq 409) {
        Write-ResourceStatus -Kind "Logging Sink" -Name $SinkName -State "EXISTS" -Detail "-> $AuditBucket"
    } else {
        throw "Failed to create Cloud Logging sink '$SinkName': HTTP $($resp.StatusCode) $($resp.Raw)"
    }
}

Write-Host "=== Bootstrapping floci-gcp ($FlociUrl, project=$ProjectId, location=$Location) ===" -ForegroundColor Cyan

# Wait briefly for floci-gcp health
$healthy = $false
for ($i = 0; $i -lt 15; $i++) {
    $health = Invoke-FlociApi -Method GET -Url "$FlociUrl/_floci/health" -TimeoutSec 5
    if ($health.Ok) {
        Write-Host ("[READY] floci-gcp status={0} version={1}" -f $health.Json.status, $health.Json.version) -ForegroundColor Green
        $healthy = $true
        break
    }
    Start-Sleep -Seconds 2
}
if (-not $healthy) {
    throw "floci-gcp at $FlociUrl is not healthy"
}

# 1. GCS buckets
Ensure-Bucket -BucketName "ota-vouchers"
Ensure-Bucket -BucketName "ota-audit-logs"

# 2. Pub/Sub topics & subscriptions (DLQ maxDeliveryAttempts=5)
Ensure-PubSubTopic -TopicName "booking-events"
Ensure-PubSubTopic -TopicName "booking-events-dlq"
Ensure-PubSubSubscription -SubName "booking-events-fulfillment" -TopicName "booking-events" -DeadLetterTopic "booking-events-dlq" -MaxDeliveryAttempts 5
Ensure-PubSubSubscription -SubName "booking-events-audit" -TopicName "booking-events"

# 3. Secret Manager secrets
Ensure-Secret -SecretId "hotel-supplier-api-key" -SecretValue $HotelSupplierKey
Ensure-Secret -SecretId "flight-supplier-api-key" -SecretValue $FlightSupplierKey

# 4. KMS keyring & cryptoKeys (matches infra/terraform/modules/kms/main.tf)
Ensure-KmsKeyRing -KeyRingId "ota-keyring"
Ensure-KmsCryptoKey -KeyRingId "ota-keyring" -CryptoKeyId "ota-pii-key" -Spec @{
    purpose = "ENCRYPT_DECRYPT"
}
Ensure-KmsCryptoKey -KeyRingId "ota-keyring" -CryptoKeyId "ota-voucher-sign-key" -Spec @{
    purpose         = "ASYMMETRIC_SIGN"
    versionTemplate = @{ algorithm = "RSA_SIGN_PKCS1_2048_SHA256" }
}

# 5. IAM service accounts
Ensure-ServiceAccount -AccountId "search-sa" -DisplayName "OTA Search Service"
Ensure-ServiceAccount -AccountId "booking-sa" -DisplayName "OTA Booking Service"
Ensure-ServiceAccount -AccountId "fulfillment-sa" -DisplayName "OTA Fulfillment Service"

# 6. Cloud Tasks queue
Ensure-TasksQueue -QueueName "booking-expiry-queue"

# 7. Cloud Logging sink -> ota-audit-logs
Ensure-LogSink -SinkName "ota-booking-audit-sink" -AuditBucket "ota-audit-logs" -Filter 'logName:"ota-booking-audit"'

Write-Host "=== floci-gcp bootstrap complete ===" -ForegroundColor Green
exit 0
