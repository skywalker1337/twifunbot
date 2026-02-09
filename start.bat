@echo off
title FunPay Bot Launcher
echo ========================================
echo    FunPay Bot - Запуск
echo ========================================
echo.

:: Запуск основного бота в новом окне
start "FunPay Main Bot" cmd /k "cd /d %~dp0 && node bot.js"

:: Пауза 2 сек чтобы БД не конфликтовала
timeout /t 2 /nobreak >nul

:: Запуск админ-панели в новом окне
start "FunPay Admin Bot" cmd /k "cd /d %~dp0 && node admin.js"

echo.
echo [OK] Оба бота запущены!
echo.
pause