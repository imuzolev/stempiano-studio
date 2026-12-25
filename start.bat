@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo Starting StemPiano Studio at http://127.0.0.1:8000 ...
start "" http://127.0.0.1:8000
"%~dp0.venv\Scripts\python.exe" -m uvicorn backend.main:app --host 127.0.0.1 --port 8000
pause
