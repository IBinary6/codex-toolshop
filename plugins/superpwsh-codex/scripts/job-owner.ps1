param(
    [Parameter(Mandatory = $true)][uint32]$ParentId,
    [Parameter(Mandatory = $true)][ValidatePattern('^(none|[a-f0-9]{64})$')][string]$ChatHash,
    [ValidatePattern('^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$')][string]$TestNamespace
)

$ErrorActionPreference = 'Stop'
try {
    Add-Type -Path (Join-Path $PSScriptRoot 'JobOwner.cs') -ReferencedAssemblies System.Web.Extensions.dll
    exit [SuperPwshJobOwner]::Run($ParentId, $ChatHash, $TestNamespace)
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
