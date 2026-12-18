# Run from Windows PowerShell 5.1. Only the embedded loopback server runs, with a test string.
param([string]$AppFile = "$([char]0x58f0)$([char]0x4f34).exe")
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$path = Join-Path $root $AppFile
$assembly = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes($path))
if ($assembly.EntryPoint.DeclaringType.Name -ne 'Desktop' -or $assembly.GetType('TestHost') -or !$assembly.GetType('OpenAI')) {
    throw 'Unexpected build type'
}
$access = [Reflection.BindingFlags]'Instance,NonPublic'
$temporary = Join-Path $env:TEMP ([guid]::NewGuid().ToString('N'))
$vault = $assembly.GetType('KeyVault').GetConstructors($access)[0].Invoke([object[]]@($temporary.PSObject.BaseObject))
$study = $assembly.GetType('Study').GetConstructors($access)[0].Invoke([object[]]@(($root+'\'),$null))
$server = $assembly.GetType('Server').GetConstructors($access)[0].Invoke([object[]]@('offline-package-marker',$study,$vault))
try {
    $address = [uri]$server.Address
    $base = $address.GetLeftPart([UriPartial]::Authority)
    if ($address.Host -ne '127.0.0.1') { throw 'Invalid loopback host' }
    $client = New-Object System.Net.WebClient
    $client.Proxy = $null
    $icon = $client.DownloadData("$base/favicon.ico")
    if ([Convert]::ToBase64String($icon) -cne [Convert]::ToBase64String([IO.File]::ReadAllBytes((Join-Path $root 'src\app.ico')))) {
        throw 'Outdated window icon'
    }
    foreach ($asset in (Get-ChildItem (Join-Path $root 'web') -File)) {
        $url = if ($asset.Name -eq 'index.html') { "$base/" } else { "$base/$($asset.Name)" }
        $served = $client.DownloadData($url)
        # git archive and the checkout may use different newlines for UTF-8 web sources.
        $utf8 = [Text.UTF8Encoding]::new($false,$true)
        $expectedText = $utf8.GetString([IO.File]::ReadAllBytes($asset.FullName)).Replace("`r`n","`n")
        if ($utf8.GetString($served).Replace("`r`n","`n") -cne $expectedText) {
            throw "Outdated resource $($asset.Name)"
        }
    }
    $client.Headers.Set('Origin', $base)
    $client.Headers.Set('X-Session', $address.Fragment.Substring(1))
    $client.Headers.Set('Content-Type','application/json')
    if ($client.UploadString("$base/api/state",'POST','{}') -ne '{"key":"env"}') { throw 'Key state error' }
    $client.Headers.Set('Content-Type','application/json')
    $prefs = $client.UploadString("$base/api/study",'POST','{"action":"prefs"}') | ConvertFrom-Json
    $client.Headers.Set('Content-Type','application/json')
    $memory = [Text.Encoding]::UTF8.GetString($client.UploadData("$base/api/memory",'POST',[Text.Encoding]::UTF8.GetBytes('{"action":"read"}'))) | ConvertFrom-Json
    $context = $study.GetType().GetMethod('LiveContext',$access).Invoke($study,@())
    $expected = $memory.enabled -and ($memory.recent.Count -gt 0 -or $memory.note.Length -gt 0)
    if ([bool]$context -ne $expected) { throw 'Mismatch in Live memory settings' }
    if ($expected) {
        $seed = $context | ConvertFrom-Json
        if ($seed.background -cne $memory.note -or ($seed.recent -join '|') -cne ($memory.recent -join '|')) {
            throw 'Memory preview does not match Live input'
        }
    }
    Write-Output "Release: memory=$($memory.enabled) recent=$($memory.recent.Count) preview matches startup background"
    Write-Output "Release: linked=$($prefs.linked) auto=$($prefs.automatic)"
    if ((Get-ChildItem -LiteralPath $root -Filter '*.local.json') -and -not $prefs.linked) {throw 'Link configuration not loaded'}
    Write-Output 'PASS: release assembly, production entry point, loopback host, key state and embedded files'
} finally {
    if ($client) { $client.Dispose() }
    $server.Dispose()
}
