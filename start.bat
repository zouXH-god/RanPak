@echo off
setlocal
chcp 65001 >nul
title Ran-Pak 开发服务启动器

:: 所有服务共用此控制台，由启动器统一停止和重启。
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-dev.ps1" %*
set "RANPAK_EXIT_CODE=%ERRORLEVEL%"
if not "%RANPAK_EXIT_CODE%"=="0" (
  echo.
  echo 启动器退出，错误代码：%RANPAK_EXIT_CODE%
  pause
)
exit /b %RANPAK_EXIT_CODE%
