# 봇과 외부 연결을 Windows 작업 스케줄러로 돌린다. 창이 없고, 이 창이나 다른 앱을 닫아도 계속 돈다.
param([ValidateSet('start', 'stop')][string]$Do = 'start')
$ErrorActionPreference = 'Stop'
$py = 'C:\Project\duckenv\Scripts\pythonw.exe'
$tasks = [ordered]@{ 'Hullbot-Web' = '-X utf8 -m hullbot web --no-browser'; 'Hullbot-Share' = '-X utf8 -m hullbot share' }
foreach ($name in $tasks.Keys) {
  $old = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
  if ($old) { Stop-ScheduledTask -TaskName $name }
}
Remove-Item "$PSScriptRoot\state\public_url.txt" -ErrorAction SilentlyContinue
if ($Do -eq 'stop') { Write-Host '봇과 외부 연결을 껐습니다. 모의 계좌와 기록은 남아 있습니다.'; exit }
Start-Sleep -Seconds 1
if (Get-NetTCPConnection -State Listen -LocalPort 8790 -ErrorAction SilentlyContinue) {
  Write-Host "봇이 이미 다른 창에서 실행 중입니다. 그 검은 창을 닫고 다시 실행하세요."; exit 1
}
foreach ($name in $tasks.Keys) {
  $a = New-ScheduledTaskAction -Execute $py -Argument $tasks[$name] -WorkingDirectory $PSScriptRoot
  $s = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -DontStopOnIdleEnd -MultipleInstances IgnoreNew
  $p = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
  $null = Register-ScheduledTask -TaskName $name -Action $a -Settings $s -Principal $p -Force
  Start-ScheduledTask -TaskName $name
}
$f = "$PSScriptRoot\state\public_url.txt"
for ($i = 0; $i -lt 60 -and -not (Test-Path $f); $i++) { Start-Sleep -Milliseconds 500 }
Write-Host "켰습니다. 이 창을 닫아도 계속 돕니다."
Write-Host "이 PC에서 조작: http://127.0.0.1:8790/"
if (Test-Path $f) { Write-Host "외부에서 보기:  $(Get-Content $f)" } else { Write-Host '외부 주소를 아직 받지 못했습니다. 잠시 뒤 자동매매 패널에서 확인하세요.' }
