@echo off
echo =========================================
echo   Build Android Speech App
echo =========================================

echo.
echo [1/3] Building frontend (tsc and vite build)...
call npm run build
if %errorlevel% neq 0 (
    echo [ERROR] Frontend build failed!
    exit /b %errorlevel%
)

echo.
echo [2/3] Syncing to Capacitor Android native layer...
call npx cap sync android
if %errorlevel% neq 0 (
    echo [ERROR] Capacitor sync failed!
    exit /b %errorlevel%
)

echo.
echo [3/3] Assembling Android APK via Gradle...
cd android
call gradlew.bat assembleDebug
if %errorlevel% neq 0 (
    echo [ERROR] Gradle build failed! Check android/local.properties or SDK config.
    cd ..
    exit /b %errorlevel%
)
cd ..

echo.
echo =========================================
echo   SUCCESS!
echo   APK location:
echo   %~dp0android\app\build\outputs\apk\debug\app-debug.apk
echo =========================================
exit /b 0
