<#
.SYNOPSIS
    Generates an isolated kubeconfig for the floci-gcp emulated GKE cluster (rancher/k3s).

.DESCRIPTION
    Windows PowerShell 5.1 compatible.
    Reads gke_cluster_name, gke_endpoint, and gke_ca_certificate from Terraform outputs first
    (when available), then falls back to the floci-gcp GKE REST API in path mode
    (http://localhost:4588/container/v1/...) because *.localhost DNS fails in PowerShell 5.1
    on Windows (see docs/floci-compatibility.md).

    Handles authentication cleanly:
      - Uses masterAuth.clientCertificate + clientKey when returned by the GKE API.
      - Uses masterAuth.username + password when returned without client certs.
      - Otherwise uses static bearer token (default "floci"), which floci-gcp's k3s token
        webhook accepts and maps to cluster-admin without needing gke-gcloud-auth-plugin.
      - Pass -UseExecAuth to emit gke-gcloud-auth-plugin exec config for real GCP GKE.
#>
[CmdletBinding()]
param(
    [string]$TerraformDir = "infra\terraform\envs\floci-local",
    [string]$FlociBaseUrl = "http://localhost:4588",
    [string]$ProjectId = "floci-local",
    [string]$Location = "us-central1",
    [string]$ClusterName = "ota-gke-cluster",
    [string]$OutputPath = ".kube\floci-gke.yaml",
    [string]$Token = "floci",
    [switch]$UseExecAuth
)

$ErrorActionPreference = "Stop"

function Resolve-RepoPath {
    param([Parameter(Mandatory = $true)][string]$PathValue)
    if ([System.IO.Path]::IsPathRooted($PathValue)) {
        return $PathValue
    }
    $repoRoot = Split-Path -Parent $PSScriptRoot
    return [System.IO.Path]::GetFullPath((Join-Path $repoRoot $PathValue))
}

function ConvertTo-YamlSingleQuoted {
    param([Parameter(Mandatory = $true)][string]$Value)
    $escaped = $Value.Replace("'", "''")
    return "'$escaped'"
}

function ConvertTo-Base64IfPem {
    param([string]$Value)
    if ([string]::IsNullOrWhiteSpace($Value)) {
        return ""
    }
    $trimmed = $Value.Trim()
    if ($trimmed.StartsWith("-----BEGIN")) {
        return [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($trimmed))
    }
    # Validate base64 cleanly (strip whitespace/newlines if any).
    $compact = ($trimmed -replace "\s+", "")
    try {
        $null = [Convert]::FromBase64String($compact)
        return $compact
    } catch {
        throw "Invalid base64 value for GKE certificate/key: $($_.Exception.Message)"
    }
}

function Invoke-FlociClusterDescribe {
    param(
        [Parameter(Mandatory = $true)][string]$BaseUrl,
        [Parameter(Mandatory = $true)][string]$Project,
        [Parameter(Mandatory = $true)][string]$RegionOrZone,
        [Parameter(Mandatory = $true)][string]$Name,
        [Parameter(Mandatory = $true)][string]$BearerToken
    )
    $cleanBase = $BaseUrl.TrimEnd("/")
    $uri = "$cleanBase/container/v1/projects/$([Uri]::EscapeDataString($Project))/locations/$([Uri]::EscapeDataString($RegionOrZone))/clusters/$([Uri]::EscapeDataString($Name))"
    try {
        $resp = Invoke-WebRequest -Method GET -Uri $uri -Headers @{ Authorization = "Bearer $BearerToken" } -UseBasicParsing -TimeoutSec 20
        return ($resp.Content | ConvertFrom-Json)
    } catch {
        $statusCode = 0
        $detail = $_.Exception.Message
        if ($_.Exception.Response) {
            try {
                $statusCode = [int]$_.Exception.Response.StatusCode
                $stream = $_.Exception.Response.GetResponseStream()
                if ($stream) {
                    $reader = New-Object System.IO.StreamReader($stream)
                    $detail = $reader.ReadToEnd()
                    $reader.Close()
                }
            } catch {}
        }
        throw "Failed to describe GKE cluster via '$uri' (HTTP $statusCode): $detail"
    }
}

function Get-TerraformOutputValue {
    param(
        [object]$Outputs,
        [string]$Key
    )
    if ($null -eq $Outputs) {
        return $null
    }
    $prop = $Outputs.PSObject.Properties[$Key]
    if ($null -eq $prop -or $null -eq $prop.Value) {
        return $null
    }
    return $prop.Value.value
}

$resolvedTfDir = Resolve-RepoPath -PathValue $TerraformDir
$resolvedOutputPath = Resolve-RepoPath -PathValue $OutputPath

$resolvedClusterName = $ClusterName
$endpoint = ""
$caCertB64 = ""
$clientCertB64 = ""
$clientKeyB64 = ""
$basicUser = ""
$basicPass = ""
$sourceNotes = New-Object System.Collections.Generic.List[string]

# 1. Try Terraform outputs first when terraform CLI and state directory are present.
$terraformCmd = Get-Command terraform -ErrorAction SilentlyContinue
if ($terraformCmd -and (Test-Path $resolvedTfDir)) {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $tfRaw = & $terraformCmd.Source "-chdir=$resolvedTfDir" output -json 2>$null
        $tfExit = [int]$LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEap
    }
    if ($tfExit -eq 0 -and $tfRaw) {
        $tfText = ($tfRaw -join "`n").Trim()
        if ($tfText -and $tfText -ne "{}") {
            try {
                $tfOutputs = $tfText | ConvertFrom-Json
                $tfCluster = Get-TerraformOutputValue -Outputs $tfOutputs -Key "gke_cluster_name"
                $tfEndpoint = Get-TerraformOutputValue -Outputs $tfOutputs -Key "gke_endpoint"
                $tfCa = Get-TerraformOutputValue -Outputs $tfOutputs -Key "gke_ca_certificate"
                if ($tfCluster) { $resolvedClusterName = [string]$tfCluster }
                if ($tfEndpoint) { $endpoint = [string]$tfEndpoint }
                if ($tfCa) { $caCertB64 = ConvertTo-Base64IfPem -Value ([string]$tfCa) }
                if ($endpoint -and $caCertB64) {
                    $sourceNotes.Add("terraform outputs ($resolvedTfDir)")
                }
            } catch {
                Write-Warning "Could not parse Terraform outputs JSON: $($_.Exception.Message)"
            }
        }
    }
}

# 2. Query floci-gcp GKE API (path mode) if endpoint/CA missing or to inspect masterAuth client creds.
if (-not $endpoint -or -not $caCertB64) {
    $cluster = Invoke-FlociClusterDescribe -BaseUrl $FlociBaseUrl -Project $ProjectId -RegionOrZone $Location -Name $resolvedClusterName -BearerToken $Token
    if ($cluster.name) { $resolvedClusterName = [string]$cluster.name }
    if (-not $endpoint -and $cluster.endpoint) { $endpoint = [string]$cluster.endpoint }
    if (-not $caCertB64 -and $cluster.masterAuth -and $cluster.masterAuth.clusterCaCertificate) {
        $caCertB64 = ConvertTo-Base64IfPem -Value ([string]$cluster.masterAuth.clusterCaCertificate)
    }
    if ($cluster.masterAuth) {
        if ($cluster.masterAuth.clientCertificate) {
            $clientCertB64 = ConvertTo-Base64IfPem -Value ([string]$cluster.masterAuth.clientCertificate)
        }
        if ($cluster.masterAuth.clientKey) {
            $clientKeyB64 = ConvertTo-Base64IfPem -Value ([string]$cluster.masterAuth.clientKey)
        }
        if ($cluster.masterAuth.username) { $basicUser = [string]$cluster.masterAuth.username }
        if ($cluster.masterAuth.password) { $basicPass = [string]$cluster.masterAuth.password }
    }
    $sourceNotes.Add("floci-gcp GKE API ($FlociBaseUrl/container/v1/...)")
}

if ([string]::IsNullOrWhiteSpace($endpoint)) {
    throw "Unable to determine gke_endpoint for cluster '$resolvedClusterName'. Apply Terraform (Task 8) or verify floci-gcp is running at '$FlociBaseUrl'."
}
if ([string]::IsNullOrWhiteSpace($caCertB64)) {
    throw "Unable to determine gke_ca_certificate for cluster '$resolvedClusterName'. Ensure the cluster status is RUNNING."
}

$serverUrl = $endpoint.Trim()
if ($serverUrl -notmatch "^https?://") {
    $serverUrl = "https://$serverUrl"
}

$contextName = "floci-gke-$resolvedClusterName"
$userName = "$contextName-admin"

$userLines = New-Object System.Collections.Generic.List[string]
$authMode = ""
if ($UseExecAuth) {
    $authMode = "gke-gcloud-auth-plugin (exec)"
    $userLines.Add("      exec:")
    $userLines.Add("        apiVersion: client.authentication.k8s.io/v1beta1")
    $userLines.Add("        command: gke-gcloud-auth-plugin")
    $userLines.Add("        installHint: Install gke-gcloud-auth-plugin for use with kubectl")
    $userLines.Add("        provideClusterInfo: true")
} elseif ($clientCertB64 -and $clientKeyB64) {
    $authMode = "client-certificate (masterAuth)"
    $userLines.Add("      client-certificate-data: $clientCertB64")
    $userLines.Add("      client-key-data: $clientKeyB64")
} elseif ($basicUser -and $basicPass) {
    $authMode = "basic-auth (masterAuth)"
    $userLines.Add("      username: $(ConvertTo-YamlSingleQuoted -Value $basicUser)")
    $userLines.Add("      password: $(ConvertTo-YamlSingleQuoted -Value $basicPass)")
} else {
    if ([string]::IsNullOrWhiteSpace($Token)) {
        throw "No client certificate/basic auth returned by GKE API and -Token is empty."
    }
    $authMode = "bearer-token (floci-gcp k3s token webhook)"
    $userLines.Add("      token: $(ConvertTo-YamlSingleQuoted -Value $Token)")
}

$yamlLines = @(
    "apiVersion: v1"
    "kind: Config"
    "current-context: $(ConvertTo-YamlSingleQuoted -Value $contextName)"
    "clusters:"
    "  - name: $(ConvertTo-YamlSingleQuoted -Value $contextName)"
    "    cluster:"
    "      certificate-authority-data: $caCertB64"
    "      server: $(ConvertTo-YamlSingleQuoted -Value $serverUrl)"
    "contexts:"
    "  - name: $(ConvertTo-YamlSingleQuoted -Value $contextName)"
    "    context:"
    "      cluster: $(ConvertTo-YamlSingleQuoted -Value $contextName)"
    "      user: $(ConvertTo-YamlSingleQuoted -Value $userName)"
    "      namespace: ota"
    "users:"
    "  - name: $(ConvertTo-YamlSingleQuoted -Value $userName)"
    "    user:"
)
$yamlLines += $userLines

$parentDir = Split-Path -Parent $resolvedOutputPath
if (-not (Test-Path $parentDir)) {
    New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$yamlContent = ($yamlLines -join "`n") + "`n"
[System.IO.File]::WriteAllText($resolvedOutputPath, $yamlContent, $utf8NoBom)

Write-Host "Wrote kubeconfig: $resolvedOutputPath" -ForegroundColor Green
Write-Host "  Cluster : $resolvedClusterName ($serverUrl)"
Write-Host "  Context : $contextName (default namespace: ota)"
Write-Host "  Source  : $($sourceNotes -join ', ')"
Write-Host "  Auth    : $authMode"
Write-Host "  Test    : kubectl --kubeconfig `"$resolvedOutputPath`" get nodes"
