param([switch]$TestHost, [string]$Output)
$ErrorActionPreference = 'Stop'
Push-Location $PSScriptRoot
try {
    $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    $files = @(Get-ChildItem -File -LiteralPath '.\web' | Where-Object { $_.Name -notlike '*.local.*' -and $_.Extension -in '.css','.js','.html','.svg' } | ForEach-Object {
        '/resource:' + $_.FullName + ',web.' + $_.Name
    })
    $opts = @('/nologo','/optimize+','/codepage:65001','/warnaserror','/r:System.Web.Extensions.dll','/r:System.Net.Http.dll')
    if ($TestHost) {
        if (!$Output) { throw 'Test host requires an output path.' }
        $opts += @('/target:exe','tests\TestHost.cs')
    } else {
        if (!$Output) { $Output = "$([char]0x58f0)$([char]0x4f34).exe" }
        $opts += @('/target:winexe','/platform:x64','/win32icon:src\app.ico','/r:System.Windows.Forms.dll','/r:System.Drawing.dll','src\Desktop.cs','src\OpenAI.cs')
    }
    & $csc "/out:$Output" @files '/resource:src\app.ico,web.favicon.ico' /r:System.Security.dll @opts 'src\Server.cs' 'src\Journal.cs' 'src\Study.cs' 'src\ChatMemory.cs' 'src\SongHistory.cs' 'src\CodexQueue.cs' 'src\KeyVault.cs' 'src\TrackTags.cs' 'src\TrackLookup.cs' 'src\MusicLibrary.cs'
    if ($LASTEXITCODE -ne 0) { throw 'Build failed' }
} finally { Pop-Location }
