param([string]$Test)
$ErrorActionPreference='Stop'
Push-Location $PSScriptRoot
try {
    $fx = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
    $opts=@('/nologo','/codepage:65001','/warnaserror','/optimize+','/platform:x64','/r:System.Xaml.dll',
        "/r:$fx\WPF\WindowsBase.dll","/r:$fx\WPF\PresentationCore.dll","/r:$fx\WPF\PresentationFramework.dll",
        '/resource:Window.xaml,Window.xaml','/resource:app.ico,App.ico','/win32icon:app.ico')
    if ($Test) {
        $opts += @('/target:exe','/main:SmokeTest',"/out:$Test",'SmokeTest.cs')
    } else {
        $name = [string][char]0x6211 + [char]0x7684 + [char]0x5e94 + [char]0x7528
        $opts += @('/target:winexe',"/out:..\$name.exe")
    }
    & "$fx\csc.exe" @opts 'Launcher.cs'
    if ($LASTEXITCODE -ne 0) { throw 'Compilation failed.' }
} finally { Pop-Location }
