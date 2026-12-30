param(
    [string]$BaseUrl = "http://localhost:4588",
    [string]$ContainerHostUrl = "http://container.localhost:4588",
    [string]$ProjectId = "floci-local",
    [string]$Location = "us-central1",
    [string]$DockerNetwork = "docker_default",
    [switch]$SkipGkeCleanup
)

$ErrorActionPreference = "Stop"

# Run native executables safely under $ErrorActionPreference = "Stop" in Windows PowerShell 5.1
# (2>&1 otherwise converts any native stderr line into a terminating NativeCommandError).
function Invoke-NativeCapture {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$Arguments = @()
    )
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $lines = & $FilePath @Arguments 2>&1 | ForEach-Object { "$_" }
        $exitCode = [int]$LASTEXITCODE
        return [PSCustomObject]@{
            ExitCode = $exitCode
            Output   = ($lines -join "`n").Trim()
        }
    } finally {
        $ErrorActionPreference = $prevEap
    }
}

# Windows PowerShell 5.1 helper for HTTP requests against localhost (returns @{ StatusCode; Body; Raw })
function Invoke-FlociHttp {
    param(
        [string]$Method,
        [string]$Url,
        [object]$Body = $null,
        [string]$ContentType = "application/json",
        [hashtable]$Headers = @{},
        [int]$TimeoutSec = 20
    )
    $allHeaders = @{ Authorization = "Bearer floci" }
    foreach ($k in $Headers.Keys) { $allHeaders[$k] = $Headers[$k] }

    $params = @{
        Method          = $Method
        Uri             = $Url
        Headers         = $allHeaders
        UseBasicParsing = $true
        TimeoutSec      = $TimeoutSec
    }
    if ($null -ne $Body) {
        if ($Body -is [string]) {
            $params["Body"] = [System.Text.Encoding]::UTF8.GetBytes($Body)
        } else {
            $json = $Body | ConvertTo-Json -Depth 15 -Compress
            $params["Body"] = [System.Text.Encoding]::UTF8.GetBytes($json)
        }
        $params["ContentType"] = $ContentType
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

# Helper using curl.exe for *.localhost host routing (Windows PowerShell 5.1 .NET DNS rejects *.localhost)
function Invoke-CurlJson {
    param(
        [string]$Method,
        [string]$Url,
        [object]$Body = $null,
        [int]$TimeoutSec = 30
    )
    $tmpBody = $null
    $tmpOut = [System.IO.Path]::GetTempFileName()
    try {
        $curlArgs = @("-sS", "-m", "$TimeoutSec", "-X", $Method, "-H", "Authorization: Bearer floci", "-o", $tmpOut, "-w", "%{http_code}")
        if ($null -ne $Body) {
            $tmpBody = [System.IO.Path]::GetTempFileName()
            $json = if ($Body -is [string]) { $Body } else { $Body | ConvertTo-Json -Depth 15 -Compress }
            [System.IO.File]::WriteAllText($tmpBody, $json, (New-Object System.Text.UTF8Encoding($false)))
            $curlArgs += @("-H", "Content-Type: application/json", "--data-binary", "@$tmpBody")
        }
        $curlArgs += $Url
        $curlRes = Invoke-NativeCapture -FilePath "curl.exe" -Arguments $curlArgs
        $exitCode = $curlRes.ExitCode
        $codeStr = $curlRes.Output
        $raw = if (Test-Path $tmpOut) { [System.IO.File]::ReadAllText($tmpOut) } else { "" }
        $statusCode = 0
        if ($exitCode -eq 0 -and ($codeStr -match '^\d{3}$')) {
            $statusCode = [int]$codeStr
        } else {
            if (-not $raw) { $raw = $codeStr }
        }
        $parsed = $null
        if ($raw) {
            try { $parsed = $raw | ConvertFrom-Json } catch { $parsed = $null }
        }
        return [PSCustomObject]@{
            Ok         = ($statusCode -ge 200 -and $statusCode -lt 300)
            StatusCode = $statusCode
            Raw        = $raw
            Json       = $parsed
        }
    } finally {
        if ($tmpBody -and (Test-Path $tmpBody)) { Remove-Item $tmpBody -Force -ErrorAction SilentlyContinue }
        if ($tmpOut -and (Test-Path $tmpOut)) { Remove-Item $tmpOut -Force -ErrorAction SilentlyContinue }
    }
}

$results = New-Object System.Collections.Generic.List[object]
function Add-Result {
    param([string]$Service, [string]$Status, [string]$Details)
    $results.Add([PSCustomObject]@{
        Service = $Service
        Status  = $Status
        Details = $Details
    })
    $color = switch ($Status) {
        "PASS" { "Green" }
        "STUB" { "Yellow" }
        default { "Red" }
    }
    Write-Host ("[{0}] {1}: {2}" -f $Status, $Service, $Details) -ForegroundColor $color
}

$suffix = [Guid]::NewGuid().ToString("N").Substring(0, 8)
$probeContainer = "ota-floci-probe-echo-$suffix"
$probeStarted = $false
$probeContainerAttempted = $false

function Start-ProbeEcho {
    if ($probeStarted) { return $true }
    $js = @'
const http = require('http');
const hits = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => body += c);
  req.on('end', () => {
    hits.push({ ts: new Date().toISOString(), method: req.method, url: req.url, body });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
});
server.listen(8089, '0.0.0.0', () => console.log('READY'));
const ctrl = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ hits }));
});
ctrl.listen(8090, '0.0.0.0');
'@
    $b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($js))
    $cmd = "echo $b64 | base64 -d > /tmp/echo.js && node /tmp/echo.js"
    $script:probeContainerAttempted = $true
    $runRes = Invoke-NativeCapture -FilePath "docker" -Arguments @("run", "-d", "--rm", "--name", $probeContainer, "--network", $DockerNetwork, "-p", "18090:8090", "node:22-alpine", "sh", "-c", $cmd)
    if ($runRes.ExitCode -ne 0) { return $false }
    for ($i = 0; $i -lt 15; $i++) {
        Start-Sleep -Milliseconds 500
        try {
            $r = Invoke-RestMethod -Uri "http://localhost:18090/" -TimeoutSec 2
            if ($null -ne $r) {
                $script:probeStarted = $true
                return $true
            }
        } catch {}
    }
    return $false
}

function Get-ProbeHits {
    try {
        return (Invoke-RestMethod -Uri "http://localhost:18090/" -TimeoutSec 3).hits
    } catch {
        return @()
    }
}

try {
    Write-Host "=== floci-gcp Live Capability Probe ($BaseUrl, project=$ProjectId, location=$Location) ===" -ForegroundColor Cyan

    # 0. Health check
    $health = Invoke-FlociHttp -Method GET -Url "$BaseUrl/_floci/health"
    if (-not $health.Ok) {
        Add-Result "Health" "FAIL" "HTTP $($health.StatusCode): $($health.Raw)"
        throw "floci-gcp health check failed"
    }
    Add-Result "Health" "PASS" "status=$($health.Json.status), version=$($health.Json.version), gke=$($health.Json.services.gke)"

    # 1. GCS
    $bucketName = "ota-probe-$suffix"
    $logBucketName = "ota-log-probe-$suffix"
    $gcsNotes = @()
    $gcsOk = $true
    $createBucket = Invoke-FlociHttp -Method POST -Url "$BaseUrl/storage/v1/b?project=$ProjectId" -Body @{ name = $bucketName; location = "US" }
    if (-not $createBucket.Ok) {
        $gcsOk = $false; $gcsNotes += "createBucket HTTP $($createBucket.StatusCode): $($createBucket.Raw)"
    } else {
        $payloadText = "hello-floci-gcs-$suffix"
        $upload = Invoke-FlociHttp -Method POST -Url "$BaseUrl/upload/storage/v1/b/$bucketName/o?uploadType=media&name=probe%2Ftest.txt" -Body $payloadText -ContentType "text/plain"
        if (-not $upload.Ok) {
            $gcsOk = $false; $gcsNotes += "upload HTTP $($upload.StatusCode): $($upload.Raw)"
        } else {
            $dl = Invoke-FlociHttp -Method GET -Url "$BaseUrl/storage/v1/b/$bucketName/o/probe%2Ftest.txt?alt=media"
            if (-not $dl.Ok -or $dl.Raw -ne $payloadText) {
                $gcsOk = $false; $gcsNotes += "read HTTP $($dl.StatusCode) body='$($dl.Raw)'"
            } else {
                $gcsNotes += "bucket create + media upload + alt=media read OK"
            }
            $null = Invoke-FlociHttp -Method DELETE -Url "$BaseUrl/storage/v1/b/$bucketName/o/probe%2Ftest.txt"
        }
        $null = Invoke-FlociHttp -Method DELETE -Url "$BaseUrl/storage/v1/b/$bucketName"
    }
    Add-Result "GCS" ($(if ($gcsOk) { "PASS" } else { "FAIL" })) ($gcsNotes -join "; ")

    # 2. Pub/Sub (+ DLQ)
    $topicName = "ota-probe-topic-$suffix"
    $dlqName = "ota-probe-dlq-$suffix"
    $subName = "ota-probe-sub-$suffix"
    $psNotes = @()
    $psOk = $true
    $t1 = Invoke-FlociHttp -Method PUT -Url "$BaseUrl/v1/projects/$ProjectId/topics/$topicName" -Body @{}
    $t2 = Invoke-FlociHttp -Method PUT -Url "$BaseUrl/v1/projects/$ProjectId/topics/$dlqName" -Body @{}
    if (-not $t1.Ok -or -not $t2.Ok) {
        $psOk = $false; $psNotes += "topics HTTP $($t1.StatusCode)/$($t2.StatusCode): $($t1.Raw) $($t2.Raw)"
    } else {
        $subBody = @{
            topic = "projects/$ProjectId/topics/$topicName"
            ackDeadlineSeconds = 10
            deadLetterPolicy = @{
                deadLetterTopic = "projects/$ProjectId/topics/$dlqName"
                maxDeliveryAttempts = 5
            }
        }
        $sub = Invoke-FlociHttp -Method PUT -Url "$BaseUrl/v1/projects/$ProjectId/subscriptions/$subName" -Body $subBody
        if (-not $sub.Ok) {
            $psOk = $false; $psNotes += "sub create HTTP $($sub.StatusCode): $($sub.Raw)"
        } else {
            $msgB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes("{`"hello`":`"$suffix`"}"))
            $pub = Invoke-FlociHttp -Method POST -Url "$BaseUrl/v1/projects/$ProjectId/topics/$topicName`:publish" -Body @{
                messages = @(@{ data = $msgB64; attributes = @{ eventType = "probe.test" } })
            }
            if (-not $pub.Ok) {
                $psOk = $false; $psNotes += "publish HTTP $($pub.StatusCode): $($pub.Raw)"
            } else {
                $pull = Invoke-FlociHttp -Method POST -Url "$BaseUrl/v1/projects/$ProjectId/subscriptions/$subName`:pull" -Body @{ maxMessages = 5 }
                if (-not $pull.Ok -or -not $pull.Json.receivedMessages -or $pull.Json.receivedMessages.Count -lt 1) {
                    $psOk = $false; $psNotes += "pull HTTP $($pull.StatusCode): $($pull.Raw)"
                } else {
                    $ackId = $pull.Json.receivedMessages[0].ackId
                    $ack = Invoke-FlociHttp -Method POST -Url "$BaseUrl/v1/projects/$ProjectId/subscriptions/$subName`:acknowledge" -Body @{ ackIds = @($ackId) }
                    $hasDlq = ($null -ne $sub.Json.deadLetterPolicy)
                    if (-not $ack.Ok) {
                        $psOk = $false
                        $psNotes += "ack FAIL HTTP $($ack.StatusCode): $($ack.Raw)"
                    } else {
                        $psNotes += "topics+DLQ sub (dlqEchoed=$hasDlq)+publish+pull+ack(HTTP $($ack.StatusCode)) OK"
                    }
                }
            }
            $null = Invoke-FlociHttp -Method DELETE -Url "$BaseUrl/v1/projects/$ProjectId/subscriptions/$subName"
        }
        $null = Invoke-FlociHttp -Method DELETE -Url "$BaseUrl/v1/projects/$ProjectId/topics/$topicName"
        $null = Invoke-FlociHttp -Method DELETE -Url "$BaseUrl/v1/projects/$ProjectId/topics/$dlqName"
    }
    Add-Result "Pub/Sub" ($(if ($psOk) { "PASS" } else { "FAIL" })) ($psNotes -join "; ")

    # 3. Firestore (native gRPC on port 4588; probe REST too to document quirk)
    $fsNotes = @()
    $fsOk = $false
    $fsStatus = "FAIL"
    $docUrl = "$BaseUrl/v1/projects/$ProjectId/databases/(default)/documents/probe_col/doc-$suffix"
    $fsRest = Invoke-FlociHttp -Method PATCH -Url $docUrl -Body @{
        fields = @{
            greeting = @{ stringValue = "floci-$suffix" }
            count    = @{ integerValue = "42" }
        }
    }
    if ($fsRest.Ok) {
        $fsRead = Invoke-FlociHttp -Method GET -Url $docUrl
        if ($fsRead.Ok -and $fsRead.Json.fields.greeting.stringValue -eq "floci-$suffix") {
            $fsOk = $true; $fsStatus = "PASS"; $fsNotes += "REST PATCH/GET/DELETE OK"
        } else {
            $fsNotes += "REST GET HTTP $($fsRead.StatusCode)"
        }
        $null = Invoke-FlociHttp -Method DELETE -Url $docUrl
    } else {
        $fsNotes += "REST HTTP $($fsRest.StatusCode) (expected on floci-gcp 0.16.0: gRPC-only)"
        $nodeExe = (Get-Command node -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -ErrorAction SilentlyContinue)
        if (-not $nodeExe -and $env:NVM_HOME -and (Test-Path "$env:NVM_HOME\v24.22.1\node.exe")) {
            $nodeExe = "$env:NVM_HOME\v24.22.1\node.exe"
        }
        if ($nodeExe) {
            $uri = [Uri]$BaseUrl
            $grpcScript = "const http2=require('http2');const c=http2.connect('$($uri.Scheme)://$($uri.Authority)');c.on('error',e=>{console.error(e.message);process.exit(2);});const r=c.request({':method':'POST',':path':'/google.firestore.v1.Firestore/GetDocument','content-type':'application/grpc','te':'trailers'});r.on('response',h=>{console.log('status='+h[':status']+' ct='+h['content-type']+' grpc-status='+h['grpc-status']+' grpc-message='+h['grpc-message']);c.close();});r.end(Buffer.from([0,0,0,0,0]));"
            $grpcRes = Invoke-NativeCapture -FilePath $nodeExe -Arguments @("-e", $grpcScript)
            $grpcOut = $grpcRes.Output
            if ($grpcRes.ExitCode -eq 0 -and ($grpcOut -match "content-type=application/grpc|ct=application/grpc") -and ($grpcOut -match "grpc-status=5")) {
                $fsOk = $true; $fsStatus = "PASS"
                $fsNotes += "gRPC HTTP/2 GetDocument OK ($grpcOut); use FIRESTORE_EMULATOR_HOST=$($uri.Authority)"
            } else {
                $fsNotes += "gRPC probe failed (exit=$($grpcRes.ExitCode)): $grpcOut"
            }
        } else {
            $fsStatus = "STUB"
            $fsNotes += "node not found for HTTP/2 gRPC probe"
        }
    }
    Add-Result "Firestore" $fsStatus ($fsNotes -join "; ")

    # 4. Secret Manager
    $secretName = "ota-probe-secret-$suffix"
    $smNotes = @()
    $smOk = $true
    $smCreate = Invoke-FlociHttp -Method POST -Url "$BaseUrl/v1/projects/$ProjectId/secrets?secretId=$secretName" -Body @{
        replication = @{ automatic = @{} }
    }
    if (-not $smCreate.Ok) {
        $smOk = $false; $smNotes += "create HTTP $($smCreate.StatusCode): $($smCreate.Raw)"
    } else {
        $secVal = "s3cr3t-$suffix"
        $secB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($secVal))
        $smVer = Invoke-FlociHttp -Method POST -Url "$BaseUrl/v1/projects/$ProjectId/secrets/$secretName`:addVersion" -Body @{
            payload = @{ data = $secB64 }
        }
        if (-not $smVer.Ok) {
            $smOk = $false; $smNotes += "addVersion HTTP $($smVer.StatusCode): $($smVer.Raw)"
        } else {
            $smAcc = Invoke-FlociHttp -Method GET -Url "$BaseUrl/v1/projects/$ProjectId/secrets/$secretName/versions/latest:access"
            if (-not $smAcc.Ok) {
                $smOk = $false; $smNotes += "access HTTP $($smAcc.StatusCode): $($smAcc.Raw)"
            } else {
                $decoded = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($smAcc.Json.payload.data))
                $crcPresent = ($null -ne $smAcc.Json.payload.dataCrc32c)
                $crcVal = $smAcc.Json.payload.dataCrc32c
                if ($decoded -ne $secVal) {
                    $smOk = $false; $smNotes += "decoded mismatch: '$decoded'"
                } else {
                    $smNotes += "create+addVersion+access OK; dataCrc32c present=$crcPresent (val=$crcVal)"
                }
            }
        }
        $null = Invoke-FlociHttp -Method DELETE -Url "$BaseUrl/v1/projects/$ProjectId/secrets/$secretName"
    }
    Add-Result "Secret Manager" ($(if ($smOk) { "PASS" } else { "FAIL" })) ($smNotes -join "; ")

    # 5. Cloud KMS
    $krName = "ota-probe-kr-$suffix"
    $symKey = "pii-key"
    $signKey = "voucher-sign-key"
    $kmsNotes = @()
    $kmsOk = $true
    $kr = Invoke-FlociHttp -Method POST -Url "$BaseUrl/v1/projects/$ProjectId/locations/$Location/keyRings?keyRingId=$krName" -Body @{}
    if (-not $kr.Ok) {
        $kmsOk = $false; $kmsNotes += "keyRing HTTP $($kr.StatusCode): $($kr.Raw)"
    } else {
        $ck = Invoke-FlociHttp -Method POST -Url "$BaseUrl/v1/projects/$ProjectId/locations/$Location/keyRings/$krName/cryptoKeys?cryptoKeyId=$symKey" -Body @{
            purpose = "ENCRYPT_DECRYPT"
        }
        if (-not $ck.Ok) {
            $kmsOk = $false; $kmsNotes += "symKey HTTP $($ck.StatusCode): $($ck.Raw)"
        } else {
            $pt = "passport-VN123456-$suffix"
            $ptB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($pt))
            $enc = Invoke-FlociHttp -Method POST -Url "$BaseUrl/v1/projects/$ProjectId/locations/$Location/keyRings/$krName/cryptoKeys/$symKey`:encrypt" -Body @{ plaintext = $ptB64 }
            if (-not $enc.Ok) {
                $kmsOk = $false; $kmsNotes += "encrypt HTTP $($enc.StatusCode): $($enc.Raw)"
            } else {
                $dec = Invoke-FlociHttp -Method POST -Url "$BaseUrl/v1/projects/$ProjectId/locations/$Location/keyRings/$krName/cryptoKeys/$symKey`:decrypt" -Body @{ ciphertext = $enc.Json.ciphertext }
                $decText = if ($dec.Ok) { [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($dec.Json.plaintext)) } else { "" }
                if (-not $dec.Ok -or $decText -ne $pt) {
                    $kmsOk = $false; $kmsNotes += "decrypt HTTP $($dec.StatusCode): $($dec.Raw)"
                } else {
                    $kmsNotes += "encrypt/decrypt OK"
                }
            }
        }
        # Signing key probe
        $sk = Invoke-FlociHttp -Method POST -Url "$BaseUrl/v1/projects/$ProjectId/locations/$Location/keyRings/$krName/cryptoKeys?cryptoKeyId=$signKey" -Body @{
            purpose = "ASYMMETRIC_SIGN"
            versionTemplate = @{ algorithm = "RSA_SIGN_PKCS1_2048_SHA256" }
        }
        if (-not $sk.Ok) {
            $kmsOk = $false; $kmsNotes += "asymSignKey FAIL HTTP $($sk.StatusCode): $($sk.Raw)"
        } else {
            $sha256 = [System.Security.Cryptography.SHA256]::Create()
            $digestB64 = [Convert]::ToBase64String($sha256.ComputeHash([System.Text.Encoding]::UTF8.GetBytes("voucher-$suffix")))
            $sig = Invoke-FlociHttp -Method POST -Url "$BaseUrl/v1/projects/$ProjectId/locations/$Location/keyRings/$krName/cryptoKeys/$signKey/cryptoKeyVersions/1:asymmetricSign" -Body @{
                digest = @{ sha256 = $digestB64 }
            }
            if ($sig.Ok -and $sig.Json.signature) {
                $kmsNotes += "asymmetricSign(v1) OK"
            } else {
                $kmsOk = $false; $kmsNotes += "asymmetricSign FAIL HTTP $($sig.StatusCode): $($sig.Raw)"
            }
        }
        # MAC key probe
        $macKeyId = "voucher-mac-key"
        $mk = Invoke-FlociHttp -Method POST -Url "$BaseUrl/v1/projects/$ProjectId/locations/$Location/keyRings/$krName/cryptoKeys?cryptoKeyId=$macKeyId" -Body @{
            purpose = "MAC"
            versionTemplate = @{ algorithm = "HMAC_SHA256" }
        }
        if ($mk.Ok) {
            $dataB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes("voucher-$suffix"))
            $ms = Invoke-FlociHttp -Method POST -Url "$BaseUrl/v1/projects/$ProjectId/locations/$Location/keyRings/$krName/cryptoKeys/$macKeyId/cryptoKeyVersions/1:macSign" -Body @{
                data = $dataB64
            }
            if ($ms.Ok -and $ms.Json.mac) {
                $kmsNotes += "macSign(v1) OK"
            } else {
                $kmsOk = $false; $kmsNotes += "macSign FAIL HTTP $($ms.StatusCode): $($ms.Raw)"
            }
        } else {
            $kmsOk = $false; $kmsNotes += "macKey FAIL HTTP $($mk.StatusCode): $($mk.Raw)"
        }
    }
    Add-Result "Cloud KMS" ($(if ($kmsOk) { "PASS" } else { "FAIL" })) ($kmsNotes -join "; ")

    # 6. IAM + SignBlob
    $saId = "ota-probe-$suffix"
    $iamNotes = @()
    $iamOk = $true
    $iamStatus = "PASS"
    $sa = Invoke-FlociHttp -Method POST -Url "$BaseUrl/v1/projects/$ProjectId/serviceAccounts" -Body @{
        accountId = $saId
        serviceAccount = @{ displayName = "OTA Probe SA" }
    }
    if (-not $sa.Ok) {
        $iamOk = $false; $iamNotes += "createSA HTTP $($sa.StatusCode): $($sa.Raw)"
    } else {
        $saEmail = $sa.Json.email
        $iamNotes += "createSA OK ($saEmail)"
        $blobB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes("GOOG4-RSA-SHA256-probe-$suffix"))
        $sb = Invoke-FlociHttp -Method POST -Url "$BaseUrl/v1/projects/-/serviceAccounts/$saEmail`:signBlob" -Body @{
            payload = $blobB64
        }
        if ($sb.Ok -and $sb.Json.signedBlob) {
            $iamNotes += "signBlob OK (keyId=$($sb.Json.keyId))"
        } else {
            $iamNotes += "signBlob HTTP $($sb.StatusCode): $($sb.Raw)"
            $iamStatus = "STUB"
        }
        $null = Invoke-FlociHttp -Method DELETE -Url "$BaseUrl/v1/projects/$ProjectId/serviceAccounts/$saEmail"
    }
    if (-not $iamOk) {
        Add-Result "IAM + SignBlob" "FAIL" ($iamNotes -join "; ")
    } elseif ($iamStatus -eq "STUB") {
        Add-Result "IAM + SignBlob" "STUB" ($iamNotes -join "; ")
    } else {
        Add-Result "IAM + SignBlob" "PASS" ($iamNotes -join "; ")
    }

    # Start tiny echo server on docker_default to verify Tasks & Scheduler real HTTP dispatch
    $echoUp = Start-ProbeEcho
    $echoNote = if ($echoUp) { "echo-listener=UP" } else { "echo-listener=DOWN" }

    # 7. Cloud Tasks
    $queueName = "ota-probe-q-$suffix"
    $taskNotes = @($echoNote)
    $taskStatus = "PASS"
    $q = Invoke-FlociHttp -Method POST -Url "$BaseUrl/v2/projects/$ProjectId/locations/$Location/queues" -Body @{
        name = "projects/$ProjectId/locations/$Location/queues/$queueName"
    }
    if (-not $q.Ok) {
        $taskStatus = "FAIL"; $taskNotes += "createQueue HTTP $($q.StatusCode): $($q.Raw)"
    } else {
        $schedTime = [DateTime]::UtcNow.AddSeconds(3).ToString("yyyy-MM-ddTHH:mm:ssZ")
        $taskBody = @{
            task = @{
                scheduleTime = $schedTime
                httpRequest = @{
                    httpMethod = "POST"
                    url = "http://$probeContainer`:8089/task/$suffix"
                    body = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes('{"probe":"task"}'))
                }
            }
        }
        $tk = Invoke-FlociHttp -Method POST -Url "$BaseUrl/v2/projects/$ProjectId/locations/$Location/queues/$queueName/tasks" -Body $taskBody
        if (-not $tk.Ok) {
            $taskStatus = "FAIL"; $taskNotes += "createTask HTTP $($tk.StatusCode): $($tk.Raw)"
        } else {
            $taskNotes += "createQueue+createTask OK ($($tk.Json.name))"
            if ($echoUp) {
                $dispatched = $false
                for ($i = 0; $i -lt 15; $i++) {
                    Start-Sleep -Seconds 1
                    $hits = Get-ProbeHits
                    if ($hits | Where-Object { $_.url -eq "/task/$suffix" }) {
                        $dispatched = $true; break
                    }
                }
                if ($dispatched) {
                    $taskNotes += "delayed HTTP dispatch=FIRED"
                } else {
                    $taskStatus = "STUB"
                    $list = Invoke-FlociHttp -Method GET -Url "$BaseUrl/v2/projects/$ProjectId/locations/$Location/queues/$queueName/tasks"
                    $runTask = Invoke-FlociHttp -Method POST -Url "$BaseUrl/v2/$($tk.Json.name):run" -Body @{}
                    Start-Sleep -Seconds 2
                    $runHit = [bool](Get-ProbeHits | Where-Object { $_.url -eq "/task/$suffix" })
                    $taskNotes += "delayed HTTP dispatch=NOT_FIRED after 15s (remaining tasks=$($list.Json.tasks.Count)); manual :run HTTP $($runTask.StatusCode) hit=$runHit"
                }
            } else {
                $taskStatus = "STUB"
                $taskNotes += "dispatchCheck=SKIPPED(echo-listener DOWN)"
            }
        }
        $null = Invoke-FlociHttp -Method DELETE -Url "$BaseUrl/v2/projects/$ProjectId/locations/$Location/queues/$queueName"
    }
    Add-Result "Cloud Tasks" $taskStatus ($taskNotes -join "; ")

    # 8. Cloud Scheduler
    $jobName = "ota-probe-job-$suffix"
    $schedNotes = @($echoNote)
    $schedStatus = "PASS"
    $jobCreate = Invoke-FlociHttp -Method POST -Url "$BaseUrl/v1/projects/$ProjectId/locations/$Location/jobs" -Body @{
        name = "projects/$ProjectId/locations/$Location/jobs/$jobName"
        schedule = "* * * * *"
        timeZone = "Etc/UTC"
        httpTarget = @{
            uri = "http://$probeContainer`:8089/cron/$suffix"
            httpMethod = "POST"
            body = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes('{"probe":"cron"}'))
        }
    }
    if (-not $jobCreate.Ok) {
        $schedStatus = "FAIL"; $schedNotes += "createJob HTTP $($jobCreate.StatusCode): $($jobCreate.Raw)"
    } else {
        $schedNotes += "createJob OK"
        # Try manual run endpoint first
        $runResp = Invoke-FlociHttp -Method POST -Url "$BaseUrl/v1/projects/$ProjectId/locations/$Location/jobs/$jobName`:run" -Body @{}
        Start-Sleep -Seconds 3
        $manualHit = $false
        if ($echoUp) {
            $hits = Get-ProbeHits
            $manualHit = [bool]($hits | Where-Object { $_.url -eq "/cron/$suffix" })
        }
        $schedNotes += "manualRun HTTP $($runResp.StatusCode) hit=$manualHit"
        if (-not $manualHit) {
            $schedStatus = "STUB"
        }
        # Also verify automatic cron firing (ScheduleDispatcher ticks every 10s, cron is * * * * *)
        if ($echoUp) {
            Write-Host "  Waiting up to 70s to observe Cloud Scheduler automatic cron firing..." -ForegroundColor DarkGray
            $cronHit = $false
            $baselineCount = @(Get-ProbeHits | Where-Object { $_.url -eq "/cron/$suffix" }).Count
            for ($i = 0; $i -lt 70; $i++) {
                Start-Sleep -Seconds 1
                $currentCount = @(Get-ProbeHits | Where-Object { $_.url -eq "/cron/$suffix" }).Count
                if ($currentCount -gt $baselineCount) {
                    $cronHit = $true; break
                }
            }
            if ($cronHit) {
                $schedStatus = "PASS"
                $schedNotes += "autoCron=FIRED"
            } else {
                if ($schedStatus -eq "PASS") { $schedStatus = "STUB" }
                $schedNotes += "autoCron=NOT_FIRED(70s)"
            }
        }
        $null = Invoke-FlociHttp -Method DELETE -Url "$BaseUrl/v1/projects/$ProjectId/locations/$Location/jobs/$jobName"
    }
    Add-Result "Cloud Scheduler" $schedStatus ($schedNotes -join "; ")

    # 9. Cloud Logging + Sink
    $logNotes = @()
    $logStatus = "PASS"
    $null = Invoke-FlociHttp -Method POST -Url "$BaseUrl/storage/v1/b?project=$ProjectId" -Body @{ name = $logBucketName; location = "US" }
    $sinkName = "ota-probe-sink-$suffix"
    $sink = Invoke-FlociHttp -Method POST -Url "$BaseUrl/v2/projects/$ProjectId/sinks" -Body @{
        name = $sinkName
        destination = "storage.googleapis.com/$logBucketName"
        filter = "logName=`"projects/$ProjectId/logs/ota-probe-$suffix`""
    }
    if (-not $sink.Ok) {
        $logStatus = "FAIL"; $logNotes += "createSink HTTP $($sink.StatusCode): $($sink.Raw)"
    } else {
        $logNotes += "createSink OK (writerIdentity=$($sink.Json.writerIdentity))"
    }
    $wLog = Invoke-FlociHttp -Method POST -Url "$BaseUrl/v2/entries:write" -Body @{
        logName = "projects/$ProjectId/logs/ota-probe-$suffix"
        resource = @{ type = "global"; labels = @{ project_id = $ProjectId } }
        entries = @(@{
            severity = "INFO"
            jsonPayload = @{ event = "voucher.issued"; probe = $suffix }
        })
    }
    if (-not $wLog.Ok) {
        $logStatus = "FAIL"; $logNotes += "write HTTP $($wLog.StatusCode): $($wLog.Raw)"
    } else {
        $lLog = Invoke-FlociHttp -Method POST -Url "$BaseUrl/v2/entries:list" -Body @{
            resourceNames = @("projects/$ProjectId")
            filter = "logName=`"projects/$ProjectId/logs/ota-probe-$suffix`""
        }
        if (-not $lLog.Ok -or -not $lLog.Json.entries -or $lLog.Json.entries.Count -lt 1) {
            $logStatus = "FAIL"; $logNotes += "list HTTP $($lLog.StatusCode): $($lLog.Raw)"
        } else {
            $logNotes += "write+list OK (entries=$($lLog.Json.entries.Count))"
        }
        Start-Sleep -Seconds 3
        $objs = Invoke-FlociHttp -Method GET -Url "$BaseUrl/storage/v1/b/$logBucketName/o"
        $objCount = if ($objs.Ok -and $objs.Json.items) { $objs.Json.items.Count } else { 0 }
        if ($objCount -gt 0) {
            $logNotes += "sinkExportToGCS=YES ($objCount obj)"
            foreach ($item in $objs.Json.items) {
                $encName = [Uri]::EscapeDataString($item.name)
                $null = Invoke-FlociHttp -Method DELETE -Url "$BaseUrl/storage/v1/b/$logBucketName/o/$encName"
            }
        } else {
            if ($logStatus -eq "PASS") { $logStatus = "STUB" }
            $logNotes += "sinkExportToGCS=NO (0 objs in $logBucketName after 3s)"
        }
    }
    $null = Invoke-FlociHttp -Method DELETE -Url "$BaseUrl/v2/projects/$ProjectId/sinks/$sinkName"
    $null = Invoke-FlociHttp -Method DELETE -Url "$BaseUrl/storage/v1/b/$logBucketName"
    Add-Result "Cloud Logging + Sink" $logStatus ($logNotes -join "; ")

    # 10. GKE (HARD GATE)
    $gkeCluster = "floci-gate-$suffix"
    $gkeNotes = @()
    $gkeOk = $false
    $clusterBase = "$ContainerHostUrl/v1/projects/$ProjectId/locations/$Location/clusters"
    $listHost = Invoke-CurlJson -Method GET -Url $clusterBase
    $listPath = Invoke-FlociHttp -Method GET -Url "$BaseUrl/container/v1/projects/$ProjectId/locations/$Location/clusters"
    $gkeNotes += "hostMode=HTTP $($listHost.StatusCode), pathMode=HTTP $($listPath.StatusCode)"

    $createCluster = Invoke-CurlJson -Method POST -Url $clusterBase -Body @{
        cluster = @{
            name = $gkeCluster
            initialNodeCount = 1
        }
    } -TimeoutSec 60
    if (-not $createCluster.Ok) {
        $gkeNotes += "createCluster HTTP $($createCluster.StatusCode): $($createCluster.Raw)"
    } else {
        $gkeNotes += "createCluster op=$($createCluster.Json.name) status=$($createCluster.Json.status)"
        $clusterUrl = "$clusterBase/$gkeCluster"
        $state = $null
        $clusterObj = $null
        Write-Host "  Waiting up to 180s for GKE cluster '$gkeCluster' (k3s) to reach RUNNING..." -ForegroundColor DarkGray
        for ($i = 0; $i -lt 60; $i++) {
            Start-Sleep -Seconds 3
            $desc = Invoke-CurlJson -Method GET -Url $clusterUrl -TimeoutSec 15
            if ($desc.Ok) {
                $clusterObj = $desc.Json
                $state = $clusterObj.status
                if ($i % 5 -eq 0 -or $state -eq "RUNNING" -or $state -eq "ERROR") {
                    Write-Host ("    [{0}s] status={1} endpoint={2}" -f (($i + 1) * 3), $state, $clusterObj.endpoint) -ForegroundColor DarkGray
                }
                if ($state -eq "RUNNING" -or $state -eq "ERROR") { break }
            }
        }
        $gkeNotes += "finalStatus=$state"
        $psRes = Invoke-NativeCapture -FilePath "docker" -Arguments @("ps", "-a", "--format", "{{.Names}}|{{.Image}}|{{.Status}}|{{.Ports}}")
        $k3sContainers = @()
        if ($psRes.ExitCode -eq 0 -and $psRes.Output) {
            $k3sContainers = ($psRes.Output -split '\r?\n') | Where-Object { $_ -match "k3s|floci-gate|$gkeCluster|gke" }
        }
        if ($k3sContainers) {
            $gkeNotes += "backingContainers=$($k3sContainers -join ' || ')"
        } else {
            $gkeNotes += "backingContainers=NONE"
        }

        if ($state -eq "RUNNING" -and $clusterObj.endpoint) {
            $ep = $clusterObj.endpoint
            $caB64 = $clusterObj.masterAuth.clusterCaCertificate
            $gkeNotes += "endpoint=$ep, version=$($clusterObj.currentMasterVersion), caLen=$($caB64.Length)"
            $apiUrl = if ($ep -match '^https?://') { "$ep/version" } else { "https://$ep/version" }
            $k8sRes = Invoke-NativeCapture -FilePath "curl.exe" -Arguments @("-sSk", "-m", "5", "-w", "`n%{http_code}", $apiUrl)
            $k8sExit = $k8sRes.ExitCode
            $k8sOut = $k8sRes.Output
            $gkeNotes += "k8sProbe($apiUrl) exit=$k8sExit out=$($k8sOut -replace '\r?\n',' ')"

            if ($k8sExit -eq 0 -and ($k8sOut -match 'gitVersion|200|401|403')) {
                $gkeOk = $true
            }
            # Also try TLS verify using clusterCaCertificate if present
            if ($caB64) {
                $caFile = [System.IO.Path]::GetTempFileName()
                try {
                    [System.IO.File]::WriteAllBytes($caFile, [Convert]::FromBase64String($caB64))
                    $caRes = Invoke-NativeCapture -FilePath "curl.exe" -Arguments @("-sS", "-m", "5", "--ssl-no-revoke", "--cacert", $caFile, "-w", "`n%{http_code}", $apiUrl)
                    $gkeNotes += "k8sCaProbe(--ssl-no-revoke) exit=$($caRes.ExitCode)"
                    if ($caRes.ExitCode -ne 0 -and $caRes.Output) {
                        $gkeNotes += "k8sCaProbeOut=$($caRes.Output -replace '\r?\n',' ')"
                    }
                } catch {
                    $gkeNotes += "k8sCaProbe err=$_"
                } finally {
                    Remove-Item $caFile -Force -ErrorAction SilentlyContinue
                }
            }
        } elseif ($clusterObj) {
            $gkeNotes += "clusterJson=$($clusterObj | ConvertTo-Json -Depth 5 -Compress)"
        }

        if (-not $SkipGkeCleanup) {
            $del = Invoke-CurlJson -Method DELETE -Url $clusterUrl -TimeoutSec 60
            $gkeNotes += "deleteCluster HTTP $($del.StatusCode)"
            Start-Sleep -Seconds 3
        }
    }
    Add-Result "GKE (HARD GATE)" ($(if ($gkeOk) { "PASS" } else { "FAIL" })) ($gkeNotes -join "; ")

} finally {
    if ($probeContainerAttempted) {
        $null = Invoke-NativeCapture -FilePath "docker" -Arguments @("rm", "-f", $probeContainer)
    }
}

Write-Host ""
Write-Host "=== Summary Table ===" -ForegroundColor Cyan
$results | Format-Table -AutoSize -Wrap

$gkeFailed = $results | Where-Object { $_.Service -eq "GKE (HARD GATE)" -and $_.Status -ne "PASS" }
if ($gkeFailed) {
    Write-Host "HARD GKE GATE FAILED." -ForegroundColor Red
    exit 1
}
Write-Host "HARD GKE GATE PASSED." -ForegroundColor Green
exit 0
