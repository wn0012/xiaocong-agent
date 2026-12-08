param(
  [string]$ToolchainDir = 'C:\xiaocong\build-tools\android',
  [string]$OutDir = 'C:\xiaocong\work\client-builds\out-android'
)

$ErrorActionPreference = 'Stop'

$Root       = Split-Path -Parent $MyInvocation.MyCommand.Path
$JdkHome    = Join-Path $ToolchainDir 'jdk17'
$SdkHome    = Join-Path $ToolchainDir 'sdk'
$BuildTools = Join-Path $SdkHome 'build-tools\34.0.0'
$Platform   = Join-Path $SdkHome 'platforms\android-34\android.jar'
$BuildDir   = Join-Path $Root 'build'
$Keystore   = Join-Path $Root 'xiaocong-release.jks'

$env:JAVA_HOME = $JdkHome
$env:PATH      = "$JdkHome\bin;$BuildTools;$env:PATH"

if (Test-Path $BuildDir) { Remove-Item -Recurse -Force $BuildDir }
New-Item -ItemType Directory -Force -Path "$BuildDir\res_compiled", "$BuildDir\gen", "$BuildDir\classes", "$BuildDir\dex", $OutDir | Out-Null

Write-Host "[1/6] Compiling resources with aapt2..."
& "$BuildTools\aapt2.exe" compile --dir "$Root\res" -o "$BuildDir\res_compiled\res.zip"
if ($LASTEXITCODE -ne 0) { throw "aapt2 compile failed" }

Write-Host "[2/6] Linking APK base & generating R.java..."
& "$BuildTools\aapt2.exe" link -o "$BuildDir\base.apk" `
  -I $Platform `
  --manifest "$Root\AndroidManifest.xml" `
  --java "$BuildDir\gen" `
  -R "$BuildDir\res_compiled\res.zip" `
  --auto-add-overlay
if ($LASTEXITCODE -ne 0) { throw "aapt2 link failed" }

Write-Host "[3/6] Compiling Java sources..."
$javaFiles = Get-ChildItem -Path "$Root\src", "$BuildDir\gen" -Filter *.java -Recurse | ForEach-Object { $_.FullName }
& "$JdkHome\bin\javac.exe" -source 11 -target 11 -encoding UTF-8 -classpath $Platform -d "$BuildDir\classes" $javaFiles
if ($LASTEXITCODE -ne 0) { throw "javac failed" }

Write-Host "[4/6] Converting bytecode to classes.dex with d8..."
$classFiles = Get-ChildItem -Path "$BuildDir\classes" -Filter *.class -Recurse | ForEach-Object { $_.FullName }
& "$BuildTools\d8.bat" --lib $Platform --min-api 26 --output "$BuildDir\dex" $classFiles
if ($LASTEXITCODE -ne 0) { throw "d8 failed" }

Write-Host "[5/6] Packaging classes.dex & aligning..."
Copy-Item "$BuildDir\base.apk" "$BuildDir\unaligned.apk" -Force
Push-Location "$BuildDir\dex"
& "$JdkHome\bin\jar.exe" uf "$BuildDir\unaligned.apk" classes.dex
Pop-Location
if ($LASTEXITCODE -ne 0) { throw "jar add dex failed" }

$AlignedApk = Join-Path $BuildDir 'aligned.apk'
& "$BuildTools\zipalign.exe" -f -p 4 "$BuildDir\unaligned.apk" $AlignedApk
if ($LASTEXITCODE -ne 0) { throw "zipalign failed" }

Write-Host "[6/6] Signing APK..."
if (-not (Test-Path $Keystore)) {
  & "$JdkHome\bin\keytool.exe" -genkeypair -v `
    -keystore $Keystore -storepass $env:XIAOCONG_KEYSTORE_PASS -keypass $env:XIAOCONG_KEY_PASS `
    -alias xiaocong -keyalg RSA -keysize 2048 -validity 10000 `
    -dname "CN=Xiaocong, OU=Companion, O=Xiaocong, L=HK, S=HK, C=CN"
  if ($LASTEXITCODE -ne 0) { throw "keytool failed" }
}

$FinalApk = Join-Path $OutDir 'Xiaocong-Android.apk'
& "$BuildTools\apksigner.bat" sign `
  --ks $Keystore --ks-pass pass:$env:XIAOCONG_KEYSTORE_PASS --ks-key-alias xiaocong --key-pass pass:$env:XIAOCONG_KEY_PASS `
  --out $FinalApk $AlignedApk
if ($LASTEXITCODE -ne 0) { throw "apksigner sign failed" }

& "$BuildTools\apksigner.bat" verify --verbose $FinalApk
if ($LASTEXITCODE -ne 0) { throw "apksigner verify failed" }

$sizeMB = [math]::Round((Get-Item $FinalApk).Length / 1MB, 2)
Write-Host "APK_BUILD_OK: $FinalApk ($sizeMB MB)"
