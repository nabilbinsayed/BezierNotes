param(
    [Parameter(Mandatory = $true)][string]$Version,
    [Parameter(Mandatory = $true)][string]$IdentityName,
    [Parameter(Mandatory = $true)][string]$Publisher,
    [Parameter(Mandatory = $true)][string]$PublisherDisplayName,
    [string]$OutPath = "BezierNotes_${Version}_x64.msix"
)

$ErrorActionPreference = "Stop"

$cleanVersion = ($Version -split '-')[0]
$parts = $cleanVersion.Split('.')
while ($parts.Count -lt 3) { $parts += '0' }
$versionQuad = "$($parts[0]).$($parts[1]).$($parts[2]).0"

$stage = "msix-stage"
if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
New-Item -ItemType Directory -Force -Path "$stage\Assets", "$stage\bin", "$stage\licenses" | Out-Null

# Stage app binary, PDFium, bundled qpdf runtime, and license texts.
Copy-Item "target\release\beziernotes.exe" "$stage\beziernotes.exe" -Force
Copy-Item "bin\pdfium.dll" "$stage\pdfium.dll" -Force
foreach ($f in @("qpdf.exe", "qpdf30.dll", "libstdc++-6.dll", "libgcc_s_seh-1.dll", "libwinpthread-1.dll")) {
    Copy-Item "bin\$f" "$stage\bin\$f" -Force
}
Copy-Item "LICENSE" "$stage\LICENSE" -Force
Copy-Item "THIRD_PARTY_NOTICES.md" "$stage\THIRD_PARTY_NOTICES.md" -Force
if (Test-Path "licenses") {
    Copy-Item "licenses\*" "$stage\licenses\" -Recurse -Force
}

# Generate Microsoft Store logo assets from the app icon PNG.
Add-Type -AssemblyName System.Drawing
function Save-ResizedPng {
    param([string]$Src, [string]$Dst, [int]$Width, [int]$Height)
    $srcImg = [System.Drawing.Image]::FromFile((Resolve-Path $Src))
    try {
        $bmp = New-Object System.Drawing.Bitmap($Width, $Height)
        try {
            $g = [System.Drawing.Graphics]::FromImage($bmp)
            try {
                $g.Clear([System.Drawing.Color]::Transparent)
                $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
                $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
                $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
                $size = [Math]::Min($Width, $Height)
                $drawSize = [int]([Math]::Round($size * 0.84))
                $ox = [int](($Width - $drawSize) / 2)
                $oy = [int](($Height - $drawSize) / 2)
                $g.DrawImage($srcImg, $ox, $oy, $drawSize, $drawSize)
            } finally {
                $g.Dispose()
            }
            $bmp.Save($Dst, [System.Drawing.Imaging.ImageFormat]::Png)
        } finally {
            $bmp.Dispose()
        }
    } finally {
        $srcImg.Dispose()
    }
}

$iconSrc = "inkwell-app\src-tauri\icons\icon.png"
Save-ResizedPng $iconSrc "$stage\Assets\StoreLogo.png" 50 50
Save-ResizedPng $iconSrc "$stage\Assets\Square44x44Logo.png" 44 44
Save-ResizedPng $iconSrc "$stage\Assets\Square150x150Logo.png" 150 150
Save-ResizedPng $iconSrc "$stage\Assets\Wide310x150Logo.png" 310 150

# Render AppxManifest.xml
$manifest = Get-Content -Raw "packaging\msix\AppxManifest.xml.in"
$manifest = $manifest.Replace("@IDENTITY_NAME@", $IdentityName)
$manifest = $manifest.Replace("@PUBLISHER@", $Publisher)
$manifest = $manifest.Replace("@PUBLISHER_DISPLAY_NAME@", $PublisherDisplayName)
$manifest = $manifest.Replace("@VERSION_QUAD@", $versionQuad)
[System.IO.File]::WriteAllText((Join-Path (Resolve-Path $stage) "AppxManifest.xml"), $manifest, (New-Object System.Text.UTF8Encoding($false)))

# Locate makeappx.exe from the Windows SDK on the runner.
$makeappx = Get-Command makeappx.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source
if (-not $makeappx) {
    $candidates = Get-ChildItem "C:\Program Files (x86)\Windows Kits\10\bin" -Filter "makeappx.exe" -Recurse -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -like "*\x64\makeappx.exe" } |
        Sort-Object FullName -Descending
    if ($candidates) { $makeappx = $candidates[0].FullName }
}
if (-not $makeappx) {
    throw "makeappx.exe not found. Install the Windows 10/11 SDK."
}

& $makeappx pack /d $stage /p $OutPath /o
if ($LASTEXITCODE -ne 0) {
    throw "makeappx.exe failed with exit code $LASTEXITCODE"
}
Write-Host "Created MSIX package: $OutPath"
