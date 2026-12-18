#requires -Version 5.1
[CmdletBinding()]
param(
    [string] $WebView2Package,
    [string] $OutputPath
)

$ErrorActionPreference = 'Stop'
$readerDirectory = Split-Path -Parent $PSScriptRoot
$version = '1.0.3405.78'
$packageHash = 'D035807B2AABA871E8C014759626F566E96934E6CE6F0587056EE81D5228C373'
$framework = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$compiler = Join-Path $framework 'csc.exe'

if (-not (Test-Path -LiteralPath $compiler -PathType Leaf)) {
    throw 'The Windows x64 .NET Framework C# compiler was not found.'
}
if (-not $OutputPath) {
    $fileName = [string][char]0x9875 + [char]0x95F4 + '.exe'
    $OutputPath = Join-Path $readerDirectory $fileName
}
$outputFile = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputPath)
if ([IO.Path]::GetExtension($outputFile) -ine '.exe') {
    throw 'OutputPath must end in .exe.'
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.Drawing

function New-ReaderIcon([string] $Path) {
    $bitmap = [Drawing.Bitmap]::new(256, 256, [Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    $background = [Drawing.SolidBrush]::new([Drawing.Color]::FromArgb(40, 78, 62))
    $corner = [Drawing.Drawing2D.GraphicsPath]::new()
    $ink = [Drawing.Pen]::new([Drawing.Color]::FromArgb(249, 242, 222), 10)
    $png = [IO.MemoryStream]::new()

    try {
        $graphics.SmoothingMode = [Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $ink.LineJoin = [Drawing.Drawing2D.LineJoin]::Round
        $ink.StartCap = $ink.EndCap = [Drawing.Drawing2D.LineCap]::Round
        $corner.AddArc(6, 6, 76, 76, 180, 90)
        $corner.AddArc(174, 6, 76, 76, 270, 90)
        $corner.AddArc(174, 174, 76, 76, 0, 90)
        $corner.AddArc(6, 174, 76, 76, 90, 90)
        $corner.CloseFigure()
        $graphics.FillPath($background, $corner)
        $outline = [Drawing.Point[]]::new(6)
        $outline[0] = [Drawing.Point]::new(128, 79)
        $outline[1] = [Drawing.Point]::new(60, 66)
        $outline[2] = [Drawing.Point]::new(60, 172)
        $outline[3] = [Drawing.Point]::new(128, 185)
        $outline[4] = [Drawing.Point]::new(196, 172)
        $outline[5] = [Drawing.Point]::new(196, 66)
        $graphics.DrawPolygon($ink, $outline)
        $graphics.DrawLine($ink, 128, 79, 128, 185)
        $graphics.DrawLine($ink, 83, 111, 105, 115)
        $graphics.DrawLine($ink, 83, 137, 105, 141)
        $graphics.DrawLine($ink, 151, 115, 173, 111)
        $graphics.DrawLine($ink, 151, 141, 173, 137)
        $bitmap.Save($png, [Drawing.Imaging.ImageFormat]::Png)

        $bytes = $png.ToArray()
        $icon = [IO.BinaryWriter]::new([IO.File]::Create($Path))
        try {
            # A single 256-pixel PNG image in an ICO container. Zero encodes 256.
            $icon.Write([uint16]0)
            $icon.Write([uint16]1)
            $icon.Write([uint16]1)
            $icon.Write([uint32]0)
            $icon.Write([uint16]1)
            $icon.Write([uint16]32)
            $icon.Write([uint32]$bytes.Length)
            $icon.Write([uint32]22)
            $icon.Write($bytes)
        } finally {
            $icon.Dispose()
        }
    } finally {
        $png.Dispose()
        $ink.Dispose()
        $corner.Dispose()
        $background.Dispose()
        $graphics.Dispose()
        $bitmap.Dispose()
    }
}

$temporaryRoot = (Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).ProviderPath.TrimEnd('\')
$stagingPath = Join-Path $temporaryRoot ('yejian-build-' + [Guid]::NewGuid().ToString('N'))
[void] [IO.Directory]::CreateDirectory($stagingPath)

try {
    if ($WebView2Package) {
        $package = (Resolve-Path -LiteralPath $WebView2Package).ProviderPath
    } else {
        $package = Join-Path $stagingPath "microsoft.web.webview2.$version.nupkg"
        $packageUri = "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$version/microsoft.web.webview2.$version.nupkg"
        Invoke-WebRequest -UseBasicParsing -Uri $packageUri -OutFile $package
    }
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $package).Hash -ne $packageHash) {
        throw "The WebView2 package does not match the pinned $version SHA-256 hash."
    }

    $packageEntries = [ordered] @{
        'Microsoft.Web.WebView2.Core.dll' = 'lib/net462/Microsoft.Web.WebView2.Core.dll'
        'Microsoft.Web.WebView2.WinForms.dll' = 'lib/net462/Microsoft.Web.WebView2.WinForms.dll'
        'WebView2Loader.dll' = 'runtimes/win-x64/native/WebView2Loader.dll'
        'LICENSE.txt' = 'LICENSE.txt'
        'NOTICE.txt' = 'NOTICE.txt'
    }
    $archive = [IO.Compression.ZipFile]::OpenRead($package)
    try {
        foreach ($pair in $packageEntries.GetEnumerator()) {
            $entry = $archive.GetEntry($pair.Value)
            if (-not $entry) { throw "Missing WebView2 SDK entry: $($pair.Value)" }
            [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, (Join-Path $stagingPath $pair.Key))
        }
    } finally {
        $archive.Dispose()
    }

    $noticePath = Join-Path $stagingPath 'notices.txt'
    $licenses = [IO.File]::ReadAllText((Join-Path $stagingPath 'LICENSE.txt'))
    $notices = [IO.File]::ReadAllText((Join-Path $stagingPath 'NOTICE.txt'))
    [IO.File]::WriteAllText($noticePath, ($licenses + [Environment]::NewLine + [Environment]::NewLine + $notices))

    $iconPath = Join-Path $stagingPath 'YeJian.ico'
    New-ReaderIcon $iconPath
    $manifestPath = Join-Path $stagingPath 'YeJian.manifest'
    [IO.File]::WriteAllText($manifestPath, @'
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <assemblyIdentity version="1.0.0.0" processorArchitecture="amd64" name="YeJian.Reader" type="win32"/>
  <description>YeJian EPUB Reader</description>
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security><requestedPrivileges><requestedExecutionLevel level="asInvoker" uiAccess="false"/></requestedPrivileges></security>
  </trustInfo>
  <application xmlns="urn:schemas-microsoft-com:asm.v3">
    <windowsSettings>
      <dpiAware xmlns="http://schemas.microsoft.com/SMI/2005/WindowsSettings">true/pm</dpiAware>
      <dpiAwareness xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">PerMonitorV2</dpiAwareness>
      <longPathAware xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">true</longPathAware>
    </windowsSettings>
  </application>
</assembly>
'@)

    $stagedExe = Join-Path $stagingPath 'YeJian.exe'
    $arguments = @(
        '/nologo', '/target:winexe', '/platform:x64', '/codepage:65001', '/optimize+',
        "/out:$stagedExe", "/win32icon:$iconPath", "/win32manifest:$manifestPath"
    )
    foreach ($name in @('System.Windows.Forms.dll', 'System.Drawing.dll', 'System.Web.Extensions.dll', 'System.Web.dll')) {
        $arguments += '/reference:' + (Join-Path $framework $name)
    }
    foreach ($name in @('Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll')) {
        $arguments += '/reference:' + (Join-Path $stagingPath $name)
    }
    foreach ($name in @('index.html', 'styles.css', 'epub.js', 'library.js', 'reader.js')) {
        $arguments += '/resource:' + (Join-Path $readerDirectory $name) + ',' + $name
    }
    $arguments += '/resource:' + (Join-Path $PSScriptRoot 'desktop.js') + ',desktop.js'
    foreach ($name in @('Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll', 'notices.txt')) {
        $arguments += '/resource:' + (Join-Path $stagingPath $name) + ',' + $name
    }
    $arguments += (Join-Path $PSScriptRoot 'Program.cs')
    $arguments += (Join-Path $PSScriptRoot 'DesktopShelf.cs')

    & $compiler @arguments
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $stagedExe -PathType Leaf)) {
        throw 'Windows executable compilation failed.'
    }

    [void] [IO.Directory]::CreateDirectory((Split-Path -Parent $outputFile))
    [IO.File]::Copy($stagedExe, $outputFile, $true)
    Get-Item -LiteralPath $outputFile
} finally {
    $resolvedStaging = (Resolve-Path -LiteralPath $stagingPath -ErrorAction SilentlyContinue).ProviderPath
    if ($resolvedStaging -eq $stagingPath) {
        Remove-Item -LiteralPath $resolvedStaging -Recurse -Force
    }
}
