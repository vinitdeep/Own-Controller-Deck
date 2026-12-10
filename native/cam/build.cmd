@echo off
rem Builds PhoneDeckCam.dll (virtual camera media source) + PhoneDeckCamHost.exe into vendor\cam.
rem Run through `node tools/build-cam.js`, which finds Visual Studio and downloads WIL first.
rem Needs: VS 2022 Build Tools (C++), Windows 11 SDK (10.0.22000+).
setlocal
set HERE=%~dp0
set OUT=%HERE%..\..\vendor\cam
set OBJ=%HERE%.obj
if not exist "%OUT%" mkdir "%OUT%"
if not exist "%OBJ%" mkdir "%OBJ%"

set CFLAGS=/nologo /std:c++20 /EHsc /O2 /MT /W3 /DNDEBUG /DUNICODE /D_UNICODE /DWIN32 /D_WINDOWS /D_USRDLL /I"%HERE%source" /I"%HERE%.deps\wil\include"

cl %CFLAGS% /Fo"%OBJ%\\" /Fe"%OUT%\PhoneDeckCam.dll" /LD "%HERE%source\*.cpp" /link /DEF:"%HERE%source\PhoneDeckCam.def" || exit /b 1
cl /nologo /O2 /MT /W3 /DUNICODE /D_UNICODE /Fo"%OBJ%\\" /Fe"%OBJ%\PhoneDeckCamHost.exe" "%HERE%host\host.cpp" || exit /b 1
rem PhoneDeck may be running the host right now: then keep the old copy (it rarely changes)
copy /y "%OBJ%\PhoneDeckCamHost.exe" "%OUT%\PhoneDeckCamHost.exe" >nul 2>nul || echo note: PhoneDeckCamHost.exe is in use, kept the existing copy
del /q "%OUT%\*.exp" "%OUT%\*.lib" 2>nul
echo built %OUT%
