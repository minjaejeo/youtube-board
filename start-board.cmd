@echo off
rem 유튜브 보드 실행(더블클릭). 이 폴더의 .env 를 읽는다. 창을 닫으면 보드도 멈춘다.
rem 멈추면 10초 뒤 저절로 다시 켠다(멈춘 시각은 var\restarts.log). 설정 오류(끝 코드 78)면 다시 켜지 않고 멈춘다.
chcp 65001 >nul
cd /d "%~dp0"
if not exist .env (
  echo .env 파일이 없습니다. .env.example 을 .env 로 복사해 값을 채우세요. README 참고.
  pause
  exit /b 1
)
:start
echo.
echo 유튜브 보드를 시작합니다: http://localhost:5180  (이 창을 닫으면 멈춥니다)
node --env-file=.env server\main.ts
set EXITCODE=%errorlevel%
if "%EXITCODE%"=="78" (
  echo .env 설정을 고친 뒤 다시 실행하세요.
  pause
  exit /b 1
)
if not exist var mkdir var
>> var\restarts.log echo %date% %time% 보드 멈춤(끝 코드 %EXITCODE%) - 10초 뒤 다시 켬
echo 보드가 멈췄습니다(끝 코드 %EXITCODE%). 10초 뒤 다시 켭니다. 완전히 끄려면 이 창을 닫으세요.
ping -n 11 127.0.0.1 >nul
goto start
