param(
    [switch]$NoZip
)

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$src = Join-Path $root 'src'
$web = Join-Path $root 'web'
$lib = Join-Path $root 'lib'
$build = Join-Path $root 'build'
$dist = Join-Path $root 'dist'
$pkgName = 'DIY-GO-同步端'
$version = '1.3.6'
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $csc)) { throw '找不到 .NET Framework 4.8 C# 编译器(csc.exe)' }
foreach ($f in @('Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll','WebView2Loader.dll')) {
    if (-not (Test-Path -LiteralPath (Join-Path $lib $f))) { throw ('缺少 WebView2 组件: ' + $f) }
}

function Step($msg) { Write-Host ('==> ' + $msg) -ForegroundColor Cyan }

Step 'clean'
foreach ($d in @($build, $dist)) {
    if (Test-Path -LiteralPath $d) { Remove-Item -LiteralPath $d -Recurse -Force }
}
New-Item -ItemType Directory -Path $build -Force | Out-Null
New-Item -ItemType Directory -Path $dist -Force | Out-Null

Step 'copy web assets'
# The web assets live in a web/ subfolder beside the exe; the native shell
# only serves that folder to the fake app origin.
New-Item -ItemType Directory -Path (Join-Path $build 'web') -Force | Out-Null
Copy-Item -Path (Join-Path $web '*') -Destination (Join-Path $build 'web') -Recurse -Force

Step 'compile C#'
$outExe = Join-Path $build ($pkgName + '.exe')
$cscArgs = @(
    '/nologo',
    '/target:winexe',
    '/platform:x64',
    '/optimize+',
    '/codepage:65001',
    ('/win32icon:' + (Join-Path $src 'app.ico')),
    ('/win32manifest:' + (Join-Path $src 'app.manifest')),
    ('/out:' + $outExe),
    '/r:System.dll',
    '/r:System.Core.dll',
    '/r:System.Drawing.dll',
    '/r:System.Windows.Forms.dll',
    '/r:System.Security.dll',
    ('/r:' + (Join-Path $lib 'Microsoft.Web.WebView2.Core.dll')),
    ('/r:' + (Join-Path $lib 'Microsoft.Web.WebView2.WinForms.dll')),
    (Join-Path $src 'Program.cs'),
    (Join-Path $src 'AssemblyInfo.cs')
)
& $csc @cscArgs
if ($LASTEXITCODE -ne 0) { throw ('csc failed: ' + $LASTEXITCODE) }

Step 'copy WebView2 files'
foreach ($f in @('Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll','WebView2Loader.dll')) {
    Copy-Item -LiteralPath (Join-Path $lib $f) -Destination $build -Force
}
Copy-Item -LiteralPath (Join-Path $src 'app.ico') -Destination (Join-Path $build 'app.ico') -Force
if (Test-Path -LiteralPath (Join-Path $root '使用说明.txt')) {
    Copy-Item -LiteralPath (Join-Path $root '使用说明.txt') -Destination $build -Force
}

Step 'package'
$pkgDir = Join-Path $dist $pkgName
Copy-Item -LiteralPath $build -Destination $pkgDir -Recurse -Force
if (-not $NoZip) {
    $zip = Join-Path $dist ($pkgName + '-' + $version + '-win64.zip')
    if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip -Force }
    Compress-Archive -LiteralPath $pkgDir -DestinationPath $zip -CompressionLevel Optimal -Force
    Write-Host ('ZIP: ' + $zip)
}
Write-Host ('EXE: ' + (Join-Path $pkgDir ($pkgName + '.exe')))
