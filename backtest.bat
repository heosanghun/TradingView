@echo off
chcp 65001 >nul
cd /d "%~dp0"
"C:\Project\duckenv\Scripts\python.exe" -X utf8 -m hullbot backtest
pause
