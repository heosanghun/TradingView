# 봇과 외부 연결을 Windows 작업 스케줄러로 돌린다. 창이 없고, 이 창이나 다른 앱을 닫아도 계속 돈다.
# start: 켜고, 로그인할 때마다 자동으로 켜지게 한다. stop: 끄고, 자동 실행도 멈춘다. register: 등록만 한다.
param([ValidateSet('start', 'stop', 'register')][string]$Do = 'start')
$ErrorActionPreference = 'Stop'
$py = 'C:\Project\duckenv\Scripts\pythonw.exe'
$tasks = [ordered]@{ 'Hullbot-Web' = '-X utf8 -m hullbot web --no-browser'; 'Hullbot-Share' = '-X utf8 -m hullbot share' }

function Register-All {
  $me = "$env:USERDOMAIN\$env:USERNAME"
  foreach ($name in $tasks.Keys) {
    $a = New-ScheduledTaskAction -Execute $py -Argument $tasks[$name] -WorkingDirectory $PSScriptRoot
    $t = New-ScheduledTaskTrigger -AtLogOn -User $me
    $t.Delay = 'PT20S'  # 인터넷 연결을 기다린다
    $s = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -DontStopOnIdleEnd -MultipleInstances IgnoreNew
    $p = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited
    $null = Register-ScheduledTask -TaskName $name -Action $a -Trigger $t -Settings $s -Principal $p -Force
  }
}

if ($Do -eq 'register') { Register-All; Write-Host '로그인할 때 자동으로 켜지게 등록했습니다.'; exit }

foreach ($name in $tasks.Keys) {
  if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $name
    $null = Disable-ScheduledTask -TaskName $name
  }
}
Remove-Item "$PSScriptRoot\state\public_url.txt" -ErrorAction SilentlyContinue
if ($Do -eq 'stop') { Write-Host '봇과 외부 연결을 껐습니다. 다시 켜기 전까지는 로그인해도 켜지지 않습니다. 모의 계좌와 기록은 남아 있습니다.'; exit }
Start-Sleep -Seconds 1
if (Get-NetTCPConnection -State Listen -LocalPort 8790 -ErrorAction SilentlyContinue) {
  Write-Host '봇이 이미 다른 창에서 실행 중입니다. 그 검은 창을 닫고 다시 실행하세요.'; exit 1
}
Register-All
foreach ($name in $tasks.Keys) { Start-ScheduledTask -TaskName $name }
$f = "$PSScriptRoot\state\public_url.txt"
for ($i = 0; $i -lt 60 -and -not (Test-Path $f); $i++) { Start-Sleep -Milliseconds 500 }
Write-Host '켰습니다. 이 창을 닫아도 계속 돌고, PC에 로그인할 때마다 자동으로 켜집니다.'
Write-Host '이 PC에서 조작: http://127.0.0.1:8790/'
if (Test-Path $f) { Write-Host "외부에서 보기:  $(Get-Content $f)" } else { Write-Host '외부 주소를 아직 받지 못했습니다. 잠시 뒤 자동매매 패널에서 확인하세요.' }
