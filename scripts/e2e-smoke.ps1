# End-to-end smoke suite for Traveloka OTA on GCP / floci-gcp.
# Parameterized so it works identically against Docker Compose and GKE Ingress.
# Windows PowerShell 5.1 compatible.

param(
    [string]$SearchUrl = "http://localhost:3001",
    [string]$BookingUrl = "http://localhost:3002",
    [string]$SupplierUrl = "http://localhost:4000",
    [string]$FlociUrl = "http://localhost:4588",
    [string]$ProjectId = "floci-local",
    [string]$VoucherBucket = "ota-vouchers",
    [string]$BookingTopic = "booking-events",
    [string]$DlqTopic = "booking-events-dlq",
    [string]$AuthToken = "",
    [int]$FulfillmentTimeoutSec = 30,
    [int]$DlqTimeoutSec = 90
)

$ErrorActionPreference = "Stop"

$SearchUrl = $SearchUrl.TrimEnd("/")
$BookingUrl = $BookingUrl.TrimEnd("/")
$SupplierUrl = $SupplierUrl.TrimEnd("/")
$FlociUrl = $FlociUrl.TrimEnd("/")
if (-not $AuthToken) {
    $AuthToken = if ($env:CLOUDSDK_AUTH_ACCESS_TOKEN) { $env:CLOUDSDK_AUTH_ACCESS_TOKEN } else { "floci" }
}

function Invoke-Api {
    param(
        [Parameter(Mandatory = $true)][string]$Method,
        [Parameter(Mandatory = $true)][string]$Url,
        [object]$Body = $null,
        [hashtable]$Headers = @{},
        [int]$TimeoutSec = 20
    )

    $params = @{
        Method          = $Method
        Uri             = $Url
        Headers         = $Headers
        UseBasicParsing = $true
        TimeoutSec      = $TimeoutSec
    }
    if ($null -ne $Body) {
        $json = if ($Body -is [string]) { $Body } else { $Body | ConvertTo-Json -Depth 15 -Compress }
        $params["Body"] = [System.Text.Encoding]::UTF8.GetBytes($json)
        $params["ContentType"] = "application/json"
    } elseif ($Method -in @("POST", "PUT", "PATCH")) {
        # Windows PowerShell 5.1 sends application/x-www-form-urlencoded on bodyless POSTs,
        # which Fastify rejects with HTTP 415. Send an empty JSON object instead.
        $params["Body"] = [System.Text.Encoding]::UTF8.GetBytes("{}")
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
        $raw = ""
        if ($_.Exception.Response) {
            try { $statusCode = [int]$_.Exception.Response.StatusCode } catch {}
        }
        if ($_.ErrorDetails -and $_.ErrorDetails.Message) {
            $raw = $_.ErrorDetails.Message
        } elseif ($_.Exception.Response) {
            try {
                $stream = $_.Exception.Response.GetResponseStream()
                if ($stream) {
                    if ($stream.CanSeek) { $stream.Position = 0 }
                    $reader = New-Object System.IO.StreamReader($stream)
                    $raw = $reader.ReadToEnd()
                    $reader.Close()
                }
            } catch {}
        }
        if (-not $raw) {
            $raw = $_.Exception.Message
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

$flociHeaders = @{ Authorization = "Bearer $AuthToken" }

function Reset-SupplierFaults {
    $null = Invoke-Api -Method DELETE -Url "$SupplierUrl/admin/faults" -TimeoutSec 10
}

function Resolve-HostAccessibleUrl {
    param([string]$Url)
    try {
        $u = [Uri]$Url
        $target = [Uri]$FlociUrl
        if ($u.Host -eq "floci-gcp" -and $target.Host -ne "floci-gcp") {
            $builder = New-Object System.UriBuilder($u)
            $builder.Scheme = $target.Scheme
            $builder.Host = $target.Host
            $builder.Port = $target.Port
            return $builder.Uri.AbsoluteUri
        }
    } catch {}
    return $Url
}

$runId = [Guid]::NewGuid().ToString("N").Substring(0, 8)
$checkIn = [DateTime]::UtcNow.AddDays(30).ToString("yyyy-MM-dd")
$checkOut = [DateTime]::UtcNow.AddDays(32).ToString("yyyy-MM-dd")
$rawPassport = "VN99887766"
$expectedMasked = "***7766"

$results = New-Object System.Collections.Generic.List[object]
function Record-Scenario {
    param([string]$Name, [bool]$Passed, [string]$Detail)
    $status = if ($Passed) { "PASS" } else { "FAIL" }
    $color = if ($Passed) { "Green" } else { "Red" }
    $results.Add([PSCustomObject]@{
        Scenario = $Name
        Status   = $status
        Detail   = $Detail
    })
    Write-Host ("[{0}] {1}: {2}" -f $status, $Name, $Detail) -ForegroundColor $color
}

$probeSub = "e2e-dlq-probe-$runId"
$probeSubCreated = $false
$comboOfferId = $null

try {
    Write-Host "=== Traveloka OTA E2E Smoke Suite (runId=$runId) ===" -ForegroundColor Cyan
    Write-Host ("Targets: Search={0} Booking={1} Supplier={2} Floci={3}" -f $SearchUrl, $BookingUrl, $SupplierUrl, $FlociUrl) -ForegroundColor DarkGray

    # Start clean
    Reset-SupplierFaults

    # -------------------------------------------------------------------------
    # Scenario 1: Happy-path combo search -> idempotent booking -> pay -> FULFILLED -> voucher check
    # -------------------------------------------------------------------------
    try {
        $searchResp = Invoke-Api -Method GET -Url "$SearchUrl/api/v1/search?destination=DAD&checkIn=$checkIn&checkOut=$checkOut&type=combo"
        if (-not $searchResp.Ok -or -not $searchResp.Json.offers -or $searchResp.Json.offers.Count -lt 1) {
            throw "Combo search failed: HTTP $($searchResp.StatusCode) $($searchResp.Raw)"
        }
        $comboOffer = $searchResp.Json.offers | Where-Object { $_.type -eq "combo" } | Select-Object -First 1
        if (-not $comboOffer) {
            throw "No combo offer returned (offers=$($searchResp.Json.offers.Count))"
        }
        $comboOfferId = $comboOffer.offerId

        $idemKey = "e2e-happy-$runId"
        $bookingBody = @{
            offerId = $comboOfferId
            guest   = @{
                fullName       = "Nguyen Van An"
                email          = "an.nguyen.$runId@example.com"
                passportNumber = $rawPassport
            }
        }
        $bk1 = Invoke-Api -Method POST -Url "$BookingUrl/api/v1/bookings" -Headers @{ "Idempotency-Key" = $idemKey } -Body $bookingBody
        if ($bk1.StatusCode -ne 201 -or $bk1.Json.status -ne "PENDING_PAYMENT") {
            throw "Create booking failed: HTTP $($bk1.StatusCode) $($bk1.Raw)"
        }
        $happyBookingId = $bk1.Json.bookingId

        $bk2 = Invoke-Api -Method POST -Url "$BookingUrl/api/v1/bookings" -Headers @{ "Idempotency-Key" = $idemKey } -Body $bookingBody
        if ($bk2.StatusCode -ne 200 -or $bk2.Json.bookingId -ne $happyBookingId) {
            throw "Idempotent replay mismatch: HTTP $($bk2.StatusCode) id1=$happyBookingId id2=$($bk2.Json.bookingId) raw=$($bk2.Raw)"
        }

        $payResp = Invoke-Api -Method POST -Url "$BookingUrl/api/v1/bookings/$happyBookingId/pay"
        if ($payResp.StatusCode -ne 200 -or $payResp.Json.status -ne "CONFIRMED") {
            throw "Pay failed: HTTP $($payResp.StatusCode) $($payResp.Raw)"
        }

        $bookingView = $null
        $deadline = [DateTime]::UtcNow.AddSeconds($FulfillmentTimeoutSec)
        while ([DateTime]::UtcNow -lt $deadline) {
            Start-Sleep -Seconds 1
            $poll = Invoke-Api -Method GET -Url "$BookingUrl/api/v1/bookings/$happyBookingId"
            if ($poll.Ok -and $poll.Json.status -eq "FULFILLED") {
                $bookingView = $poll.Json
                break
            }
        }
        if (-not $bookingView) {
            $last = Invoke-Api -Method GET -Url "$BookingUrl/api/v1/bookings/$happyBookingId"
            throw "Booking $happyBookingId did not reach FULFILLED within ${FulfillmentTimeoutSec}s (last=$($last.Raw))"
        }
        if ($bookingView.Raw -match $rawPassport -or $null -ne $bookingView.guest.passportCiphertext) {
            throw "PII leak detected in GET /api/v1/bookings/$happyBookingId"
        }
        if ($bookingView.guest.passportMasked -ne $expectedMasked) {
            throw "Unexpected passportMasked '$($bookingView.guest.passportMasked)' (expected '$expectedMasked')"
        }
        $signature = $bookingView.voucher.signature
        $objectPath = $bookingView.voucher.objectPath
        $signedUrl = $bookingView.voucher.signedUrl
        if (-not $signature -or -not $objectPath -or -not $signedUrl) {
            throw "Booking voucher metadata incomplete: $($bookingView | ConvertTo-Json -Depth 10 -Compress)"
        }

        # Verify download from signed URL (rewriting internal floci-gcp host if running on Windows host)
        # and GCS REST alt=media endpoint.
        $accessibleSignedUrl = Resolve-HostAccessibleUrl -Url $signedUrl
        $signedDl = Invoke-Api -Method GET -Url $accessibleSignedUrl -TimeoutSec 15
        $encodedObj = [Uri]::EscapeDataString($objectPath)
        $gcsDl = Invoke-Api -Method GET -Url "$FlociUrl/storage/v1/b/$VoucherBucket/o/$encodedObj`?alt=media" -Headers $flociHeaders -TimeoutSec 15

        $voucherResp = if ($signedDl.Ok -and $signedDl.Json) { $signedDl } else { $gcsDl }
        $downloadSource = if ($signedDl.Ok -and $signedDl.Json) { "signedUrl+gcs" } else { "gcs(signedUrl=HTTP $($signedDl.StatusCode))" }
        if (-not $gcsDl.Ok -or -not $gcsDl.Json) {
            throw "GCS voucher download failed: HTTP $($gcsDl.StatusCode) $($gcsDl.Raw)"
        }
        if ($voucherResp.Json.passportMasked -ne $expectedMasked) {
            throw "Voucher passportMasked mismatch: '$($voucherResp.Json.passportMasked)'"
        }
        if ($voucherResp.Raw -match $rawPassport) {
            throw "Raw passport leaked inside GCS voucher JSON!"
        }
        if ($voucherResp.Json.bookingId -ne $happyBookingId) {
            throw "Voucher bookingId mismatch: '$($voucherResp.Json.bookingId)'"
        }
        # Verify signed URL carries a V4 signature parameter
        if ($signedUrl -notmatch "X-Goog-Signature=[0-9a-fA-F]+") {
            throw "Voucher signedUrl missing X-Goog-Signature"
        }

        Record-Scenario -Name "1. Happy-path combo + voucher" -Passed $true -Detail "bookingId=$happyBookingId status=FULFILLED idempotent=OK passportMasked=$expectedMasked sigLen=$($signature.Length) dl=$downloadSource"
    } catch {
        Record-Scenario -Name "1. Happy-path combo + voucher" -Passed $false -Detail "$_"
    }

    # -------------------------------------------------------------------------
    # Scenario 2: Fault injection (flight errorRate=1) -> degraded combo search
    # -------------------------------------------------------------------------
    try {
        $inj = Invoke-Api -Method POST -Url "$SupplierUrl/admin/faults" -Body @{
            flight = @{ errorRate = 1 }
        }
        if (-not $inj.Ok) {
            throw "Fault injection failed: HTTP $($inj.StatusCode) $($inj.Raw)"
        }

        $degResp = Invoke-Api -Method GET -Url "$SearchUrl/api/v1/search?destination=DAD&checkIn=$checkIn&checkOut=$checkOut&type=combo"
        if (-not $degResp.Ok) {
            throw "Degraded combo search failed: HTTP $($degResp.StatusCode) $($degResp.Raw)"
        }
        $degraded = @($degResp.Json.degradedSuppliers)
        $hasFlightDegraded = ($degraded -contains "flight")
        $hotelOffers = @($degResp.Json.offers | Where-Object { $_.type -eq "hotel" })
        if (-not $hasFlightDegraded) {
            throw "Expected degradedSuppliers to contain 'flight', got: $($degraded -join ',')"
        }
        if ($hotelOffers.Count -lt 1) {
            throw "Expected degraded hotel offers to be returned, got 0 (raw=$($degResp.Raw))"
        }

        Reset-SupplierFaults
        Record-Scenario -Name "2. Degraded combo search" -Passed $true -Detail "degradedSuppliers=[$($degraded -join ',')] hotelOffers=$($hotelOffers.Count)"
    } catch {
        Reset-SupplierFaults
        Record-Scenario -Name "2. Degraded combo search" -Passed $false -Detail "$_"
    }

    # -------------------------------------------------------------------------
    # Scenario 3: Fault injection (flight forceHoldFail=true) -> Saga compensation -> 502 FAILED_COMPENSATED
    # -------------------------------------------------------------------------
    try {
        if (-not $comboOfferId) {
            throw "No combo offerId available from Scenario 1"
        }
        $inj = Invoke-Api -Method POST -Url "$SupplierUrl/admin/faults" -Body @{
            flight = @{ forceHoldFail = $true }
        }
        if (-not $inj.Ok) {
            throw "Fault injection failed: HTTP $($inj.StatusCode) $($inj.Raw)"
        }

        $compResp = Invoke-Api -Method POST -Url "$BookingUrl/api/v1/bookings" -Headers @{ "Idempotency-Key" = "e2e-comp-$runId" } -Body @{
            offerId = $comboOfferId
            guest   = @{
                fullName       = "Tran Thi Binh"
                email          = "binh.tran.$runId@example.com"
                passportNumber = "VN11223344"
            }
        }
        if ($compResp.StatusCode -ne 502 -or $compResp.Json.status -ne "FAILED_COMPENSATED") {
            throw "Expected HTTP 502 FAILED_COMPENSATED, got HTTP $($compResp.StatusCode) $($compResp.Raw)"
        }

        Reset-SupplierFaults
        Record-Scenario -Name "3. Saga hold compensation" -Passed $true -Detail "bookingId=$($compResp.Json.bookingId) http=502 status=FAILED_COMPENSATED"
    } catch {
        Reset-SupplierFaults
        Record-Scenario -Name "3. Saga hold compensation" -Passed $false -Detail "$_"
    }

    # -------------------------------------------------------------------------
    # Scenario 4: Unpaid hold expiry -> /internal/bookings/:id/expire -> EXPIRED -> /pay 409
    # -------------------------------------------------------------------------
    try {
        if (-not $comboOfferId) {
            throw "No combo offerId available from Scenario 1"
        }
        $unpaid = Invoke-Api -Method POST -Url "$BookingUrl/api/v1/bookings" -Headers @{ "Idempotency-Key" = "e2e-expire-$runId" } -Body @{
            offerId = $comboOfferId
            guest   = @{
                fullName       = "Le Minh Chau"
                email          = "chau.le.$runId@example.com"
                passportNumber = "VN55667788"
            }
        }
        if ($unpaid.StatusCode -ne 201 -or $unpaid.Json.status -ne "PENDING_PAYMENT") {
            throw "Create unpaid booking failed: HTTP $($unpaid.StatusCode) $($unpaid.Raw)"
        }
        $expireBookingId = $unpaid.Json.bookingId

        $exp = Invoke-Api -Method POST -Url "$BookingUrl/internal/bookings/$expireBookingId/expire"
        if ($exp.StatusCode -ne 200 -or $exp.Json.status -ne "EXPIRED" -or $exp.Json.expired -ne $true) {
            throw "Expire endpoint failed: HTTP $($exp.StatusCode) $($exp.Raw)"
        }

        $payAfterExp = Invoke-Api -Method POST -Url "$BookingUrl/api/v1/bookings/$expireBookingId/pay"
        if ($payAfterExp.StatusCode -ne 409) {
            throw "Expected HTTP 409 on /pay after expiry, got HTTP $($payAfterExp.StatusCode) $($payAfterExp.Raw)"
        }

        Record-Scenario -Name "4. Unpaid hold expiry" -Passed $true -Detail "bookingId=$expireBookingId expire=EXPIRED payAfterExpire=HTTP 409"
    } catch {
        Record-Scenario -Name "4. Unpaid hold expiry" -Passed $false -Detail "$_"
    }

    # -------------------------------------------------------------------------
    # Scenario 5: Poison-pill message -> fulfillment-service nacks -> DLQ
    # Note: booking-service (Task 5) intercepts simulateFailure=true at hold time
    # and returns 502 FAILED_COMPENSATED, so we publish a poison-pill event for a
    # non-existent bookingId directly to booking-events to exercise fulfillment-service
    # Firestore lookup failure -> nack -> retry -> booking-events-dlq end-to-end.
    # -------------------------------------------------------------------------
    try {
        $subCreate = Invoke-Api -Method PUT -Url "$FlociUrl/v1/projects/$ProjectId/subscriptions/$probeSub" -Headers $flociHeaders -Body @{
            topic              = "projects/$ProjectId/topics/$DlqTopic"
            ackDeadlineSeconds = 10
        }
        if (-not $subCreate.Ok) {
            throw "Failed to create DLQ probe subscription '$probeSub': HTTP $($subCreate.StatusCode) $($subCreate.Raw)"
        }
        $probeSubCreated = $true

        $poisonBookingId = "bk-poison-$runId"
        $poisonEvent = @{
            eventId     = "evt-poison-$runId"
            eventType   = "booking.confirmed"
            bookingId   = $poisonBookingId
            bookingType = "combo"
            occurredAt  = [DateTime]::UtcNow.ToString("o")
        } | ConvertTo-Json -Compress
        $poisonB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($poisonEvent))
        $pubResp = Invoke-Api -Method POST -Url "$FlociUrl/v1/projects/$ProjectId/topics/$BookingTopic`:publish" -Headers $flociHeaders -Body @{
            messages = @(
                @{
                    data       = $poisonB64
                    attributes = @{
                        eventId     = "evt-poison-$runId"
                        eventType   = "booking.confirmed"
                        bookingId   = $poisonBookingId
                        bookingType = "combo"
                    }
                }
            )
        }
        if (-not $pubResp.Ok) {
            throw "Failed to publish poison-pill event to $BookingTopic`: HTTP $($pubResp.StatusCode) $($pubResp.Raw)"
        }

        $dlqFound = $false
        $deadline = [DateTime]::UtcNow.AddSeconds($DlqTimeoutSec)
        while ([DateTime]::UtcNow -lt $deadline) {
            Start-Sleep -Seconds 2
            $pull = Invoke-Api -Method POST -Url "$FlociUrl/v1/projects/$ProjectId/subscriptions/$probeSub`:pull" -Headers $flociHeaders -Body @{ maxMessages = 10 }
            if ($pull.Ok -and $pull.Json.receivedMessages) {
                $ackIds = @()
                foreach ($rm in $pull.Json.receivedMessages) {
                    $ackIds += $rm.ackId
                    if ($rm.message -and $rm.message.data) {
                        $decoded = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($rm.message.data))
                        if ($decoded -match [Regex]::Escape($poisonBookingId)) {
                            $dlqFound = $true
                        }
                    }
                    if ($rm.message -and $rm.message.attributes -and $rm.message.attributes.bookingId -eq $poisonBookingId) {
                        $dlqFound = $true
                    }
                }
                if ($ackIds.Count -gt 0) {
                    $null = Invoke-Api -Method POST -Url "$FlociUrl/v1/projects/$ProjectId/subscriptions/$probeSub`:acknowledge" -Headers $flociHeaders -Body @{ ackIds = $ackIds }
                }
                if ($dlqFound) { break }
            }
        }
        if (-not $dlqFound) {
            throw "Poison-pill message for $poisonBookingId did not arrive in $DlqTopic within ${DlqTimeoutSec}s"
        }

        Record-Scenario -Name "5. Poison-pill DLQ" -Passed $true -Detail "bookingId=$poisonBookingId nacked by fulfillment-service and landed in $DlqTopic"
    } catch {
        Record-Scenario -Name "5. Poison-pill DLQ" -Passed $false -Detail "$_"
    }

} finally {
    Reset-SupplierFaults
    if ($probeSubCreated) {
        $null = Invoke-Api -Method DELETE -Url "$FlociUrl/v1/projects/$ProjectId/subscriptions/$probeSub" -Headers $flociHeaders
    }
}

Write-Host ""
Write-Host "=== E2E Smoke Summary ===" -ForegroundColor Cyan
$results | Format-Table -AutoSize -Wrap

$failed = @($results | Where-Object { $_.Status -ne "PASS" })
if ($failed.Count -gt 0) {
    Write-Host ("{0}/{1} scenario(s) FAILED." -f $failed.Count, $results.Count) -ForegroundColor Red
    exit 1
}
Write-Host ("ALL {0}/{1} E2E scenarios PASSED." -f $results.Count, $results.Count) -ForegroundColor Green
exit 0
