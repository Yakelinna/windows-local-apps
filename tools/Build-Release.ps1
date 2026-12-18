#requires -Version 5.1
param(
    [Parameter(Mandatory=$true)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version,
    [string]$WebView2Package
)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$repo=Split-Path -Parent $PSScriptRoot
$dist=Join-Path $repo 'dist'
$stage=Join-Path $dist ('build-'+[guid]::NewGuid().ToString('N').Substring(0,10))
$tree=Join-Path $stage 'src'
$bundle=Join-Path $stage 'bundle'
$srczip=Join-Path $stage 'source.zip'
$zip=Join-Path $dist ("windows-local-apps-$Version-win-x64.zip")
$launcher="$([char]0x6211)$([char]0x7684)$([char]0x5e94)$([char]0x7528).exe"
$reader="epub-reader\$([char]0x9875)$([char]0x95f4).exe"
$speaker="SpeakEasy\$([char]0x58f0)$([char]0x4f34).exe"
$guide="SpeakEasy\$([char]0x4f7f)$([char]0x7528)$([char]0x8bf4)$([char]0x660e).md"
if ($WebView2Package) { $WebView2Package=(Resolve-Path -LiteralPath $WebView2Package).Path }
[void][IO.Directory]::CreateDirectory($stage)
Push-Location -LiteralPath $repo
try {
    # Always build from HEAD, with no user's runtime files or ignored assets.
    git archive --format=zip "--output=$srczip" HEAD
    if($LASTEXITCODE) {throw 'Unable to export source tree'}
    [IO.Compression.ZipFile]::ExtractToDirectory($srczip,$tree,[Text.Encoding]::UTF8)
    & (Join-Path $tree 'SpeakEasy\build.ps1')
    & (Join-Path $tree 'epub-reader\windows\Build.ps1') -WebView2Package $WebView2Package
    & (Join-Path $tree 'launcher\build.ps1')
    powershell.exe -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File (Join-Path $tree 'SpeakEasy\tests\package.ps1')
    if ($LASTEXITCODE) {throw 'Release check failed'}
    if ((Get-Item -LiteralPath (Join-Path $tree $speaker)).VersionInfo.FileVersion -ne "$Version.0") {throw 'Version mismatch'}
    $smoke=Join-Path $stage 'LauncherSmoke.exe'
    & (Join-Path $tree 'launcher\build.ps1') -Test $smoke
    & $smoke $tree (Join-Path $stage 'launcher.png')
    if ($LASTEXITCODE) {throw 'Launcher check failed'}
    $files=@($launcher,$reader,$speaker,$guide,'README.md','CHANGELOG.md')
    foreach($file in $files) {
        $dest=Join-Path $bundle $file
        [void][IO.Directory]::CreateDirectory((Split-Path -Parent $dest))
        [IO.File]::Copy((Join-Path $tree $file),$dest)
    }
    $assembled=Join-Path $stage 'app.zip'
    [IO.Compression.ZipFile]::CreateFromDirectory($bundle,$assembled,[IO.Compression.CompressionLevel]::Optimal,$false,[Text.Encoding]::UTF8)
    $archive=[IO.Compression.ZipFile]::OpenRead($assembled)
    try {
        $names=@($archive.Entries | ForEach-Object { $_.FullName.Replace('/','\') })
        if ($names.Count -ne $files.Count -or (Compare-Object $files $names)) {throw 'Unexpected release contents'}
    } finally { $archive.Dispose() }
    [IO.File]::Copy($assembled,$zip,$true)
    $digest=(Get-FileHash -Algorithm SHA256 -LiteralPath $zip).Hash.ToLowerInvariant()
    [IO.File]::WriteAllText("$zip.sha256", "$digest  $([IO.Path]::GetFileName($zip))"+[Environment]::NewLine,[Text.Encoding]::ASCII)
    Write-Output "Release verified: $zip"
    Write-Output "SHA-256: $digest"
    Write-Output "Clean application directory: $bundle"
} finally { Pop-Location }
