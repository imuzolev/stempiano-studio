[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$Host.UI.RawUI.WindowTitle = "StemPiano Studio — Прогресс установки и обработки (% и ETA)"

$ProjectRoot = "d:\ivantuz\work\piano"
$ProgressJson = Join-Path $ProjectRoot "data\progress.json"
$PipLog = "C:\Users\user\.gemini\antigravity\brain\a00894ec-1b63-47ee-844c-eb55e652cb5f\.system_generated\tasks\task-28.log"
$VenvSite = Join-Path $ProjectRoot ".venv\Lib\site-packages"
$ModelsDir = Join-Path $ProjectRoot "data\models"
$StartTime = Get-Date

function Format-Duration([double]$sec) {
    if ($sec -lt 0) { $sec = 0 }
    $ts = [TimeSpan]::FromSeconds([math]::Round($sec))
    if ($ts.Hours -gt 0) {
        return "{0:00}:{1:00}:{2:00}" -f $ts.Hours, $ts.Minutes, $ts.Seconds
    }
    return "{0:00}:{1:00}" -f $ts.Minutes, $ts.Seconds
}

function Draw-Bar([double]$pct, [int]$width = 42) {
    $clamped = [math]::Max(0, [math]::Min(100, $pct))
    $filled = [int][math]::Round(($clamped / 100.0) * $width)
    $empty = $width - $filled
    return "[" + ("#" * $filled) + ("-" * $empty) + "]"
}

$PipStarted = (Get-Item $PipLog -ErrorAction SilentlyContinue).CreationTime
if (-not $PipStarted) { $PipStarted = $StartTime }

while ($true) {
    Clear-Host
    Write-Host "==================================================================" -ForegroundColor Cyan
    Write-Host "   StemPiano Studio — Монитор прогресса (% и оставшееся время)    " -ForegroundColor White
    Write-Host "==================================================================" -ForegroundColor Cyan
    Write-Host ""

    if (Test-Path $ProgressJson) {
        try {
            $data = Get-Content $ProgressJson -Raw -Encoding UTF8 | ConvertFrom-Json
            $pct = [double]$data.percent
            $elapsed = [double]$data.elapsed_sec
            $bar = Draw-Bar $pct

            $etaText = "расчёт..."
            if ($null -ne $data.eta_sec) {
                $etaText = Format-Duration ([double]$data.eta_sec)
            }

            Write-Host "  РЕЖИМ: Обработка аудио (разделение дорожек + распознавание нот)" -ForegroundColor Yellow
            Write-Host "  Трек:  RBC MUSIC - Его имя - Чудный (HOLYCHORDS).mp3" -ForegroundColor Gray
            Write-Host ""
            Write-Host ("  Прогресс:  {0}  {1,5:N1}%" -f $bar, $pct) -ForegroundColor Green
            Write-Host ("  Прошло:    {0}" -f (Format-Duration $elapsed)) -ForegroundColor White
            Write-Host ("  Осталось:  ~{0}" -f $etaText) -ForegroundColor Cyan
            Write-Host ""
            Write-Host ("  Этап:      {0}" -f $data.stage) -ForegroundColor White

            if (Test-Path $ModelsDir) {
                $modelFiles = Get-ChildItem $ModelsDir -File -ErrorAction SilentlyContinue
                if ($modelFiles) {
                    $totalMB = [math]::Round(($modelFiles | Measure-Object Length -Sum).Sum / 1MB, 1)
                    Write-Host ("  Веса ИИ:   {0} файлов ({1} МБ загружено)" -f $modelFiles.Count, $totalMB) -ForegroundColor DarkGray
                }
            }

            if ($data.status -eq "completed") {
                Write-Host ""
                Write-Host "  [OK] ОБРАБОТКА ПОЛНОСТЬЮ ЗАВЕРШЕНА! Веб-сервис готов к работе." -ForegroundColor Green
                Write-Host "  Откройте http://127.0.0.1:8000 в браузере." -ForegroundColor Cyan
                break
            }
            if ($data.status -eq "failed") {
                Write-Host ""
                Write-Host "  [ОШИБКА] $($data.stage)" -ForegroundColor Red
                break
            }
        } catch {
            Write-Host "  Чтение статуса..." -ForegroundColor DarkGray
        }
    } else {
        # Phase 0: Installing ML dependencies in .venv
        $pipProcs = Get-Process -Name "python","pip" -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "*piano*" -or $_.CommandLine -like "*audio-separator*" }
        $elapsed = ((Get-Date) - $PipStarted).TotalSeconds

        # Estimate progress from installed wheels + pip temp download size (~280 MB total downloads)
        $tempBytes = 0
        Get-ChildItem "$env:TEMP\pip-unpack-*", "$env:LOCALAPPDATA\pip\cache\http-v2" -Recurse -File -ErrorAction SilentlyContinue |
            Where-Object { $_.LastWriteTime -gt $PipStarted } |
            ForEach-Object { $tempBytes += $_.Length }

        $venvBytes = 0
        if (Test-Path $VenvSite) {
            $venvBytes = (Get-ChildItem $VenvSite -Recurse -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum
        }

        $downloadedMB = [math]::Round(($tempBytes + $venvBytes * 0.45) / 1MB, 1)
        $targetMB = 310.0
        $pct = [math]::Min(96.0, [math]::Max(4.0, ($downloadedMB / $targetMB) * 100.0))
        $speedMBs = if ($elapsed -gt 5) { $downloadedMB / $elapsed } else { 0.5 }
        $etaSec = if ($speedMBs -gt 0.05) { [math]::Max(15, ($targetMB - $downloadedMB) / $speedMBs) } else { 240 }

        # Parse last meaningful line from pip log
        $lastLine = "Загрузка и установка пакетов..."
        if (Test-Path $PipLog) {
            $lines = Get-Content $PipLog -Tail 8 -ErrorAction SilentlyContinue | Where-Object { $_.Trim() -ne "" }
            if ($lines) {
                $lastLine = ($lines[-1]).Trim()
            }
        }

        $bar = Draw-Bar $pct
        Write-Host "  РЕЖИМ: Фаза 1 — Установка ML-движков (PyTorch, audio-separator, Transkun)" -ForegroundColor Yellow
        Write-Host "  (Обучение с нуля не требуется — загружаются готовые студийные нейросети)" -ForegroundColor DarkGray
        Write-Host ""
        Write-Host ("  Прогресс:  {0}  {1,5:N1}%" -f $bar, $pct) -ForegroundColor Green
        Write-Host ("  Загружено: ~{0} МБ / ~{1} МБ (скорость ~{2:N2} МБ/с)" -f $downloadedMB, [int]$targetMB, $speedMBs) -ForegroundColor Gray
        Write-Host ("  Прошло:    {0}" -f (Format-Duration $elapsed)) -ForegroundColor White
        Write-Host ("  Осталось:  ~{0} (до старта разделения трека)" -f (Format-Duration $etaSec)) -ForegroundColor Cyan
        Write-Host ""
        Write-Host "  Текущий шаг pip:" -ForegroundColor DarkGray
        Write-Host "  $lastLine" -ForegroundColor White
    }

    Write-Host ""
    Write-Host "  Обновление каждые 2 секунды... (Ctrl+C для закрытия окна)" -ForegroundColor DarkGray
    Start-Sleep -Seconds 2
}
