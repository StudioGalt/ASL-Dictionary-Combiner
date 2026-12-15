@echo off
cd /d "%~dp0"
echo Starting Studio Galt SLERP Dictionary Combiner at http://127.0.0.1:8765/
start "" "http://127.0.0.1:8765/"
python "%~dp0serve.py" 8765
