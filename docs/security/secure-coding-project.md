# 유튜브 보드 — 시큐어 코딩 프로젝트 파일

회사 공용 규칙(SC-*)을 이 저장소에서 어떻게 지키는지, 쓰는 헬퍼와 예외를 적는다.

## 구조 한눈에

- 사용자: 채널 주인 한 명(비밀번호 하나). 다른 사용자 · 등급 없음 → SC-AUTHZ-04/09(남의 객체 · 대상 등급)는 해당 없음.
- 외부 호출: 코드에 고정된 구글 주소만(`server/net.ts` `assertGoogleUrl`). 사용자 입력 주소로 접속하지 않음 → SSRF(SC-NET-03) 해당 없음.
- 저장: `node:sqlite`, 값은 모두 자리표시자(`?`).

## 헬퍼

| 규칙 | 헬퍼 | 위치 |
|---|---|---|
| SC-AUTHZ-01 로그인 기본 | 경로표 `access:'session'` 이 기본, 예외는 `access:'public'` + `# public:` 주석 | `server/app.ts`, `server/routes.ts` |
| SC-AUTH-01 실패 잠금 | 주소별 5번/10분 + 전체 20번/10분 | `server/auth.ts` |
| SC-AUTH-08 중요 기능 재인증 | 구글 연결 · 끊기: `auth.confirm` → 30분 `recentlyConfirmed`, 경로에서 `needStepUp`. 유튜브에 올리기(답글 · 영상 글 반영): 로그인과 다른 '올리기 비밀번호'(`server/postpw.ts`, 해시만 파일에) → `auth.unlockPost` → 30분 `postUnlocked`, 경로에서 `needPost`. 바꿀 때는 지금 올리기 비밀번호 필요 | `server/auth.ts`, `server/postpw.ts`, `server/routes.ts` |
| SC-AUTH-11 비밀번호 비교 | 켤 때 scrypt 해시, 같은 시간 비교 | `server/auth.ts` |
| SC-NET-06 상태 변경은 POST + 출처 · CSRF | Origin 허용 목록 · HMAC CSRF 토큰 · Host 허용 목록 | `server/app.ts` |
| SC-NET-07 외부 응답 상한 | 전체 시간 25초 · 4MB · 리다이렉트 거부 | `server/net.ts` `request` |
| SC-SECRET-01 설정 실패 시 안 켬 | `loadConfig` 오류 → 끝 코드 78 | `server/config.ts`, `server/main.ts` |
| SC-SECRET-02/03 비밀값 안 남김 | 오류 문구에서 토큰 모양 가림, 로그 · 감사에 토큰 · 댓글 원문 안 넣음 | `server/google.ts` `safeMsg`, `server/log.ts` |
| SC-SECRET-04 저장 토큰 암호화 | AES-256-GCM, 풀기 실패 시 평문 대체 없음 | `server/secretbox.ts` |
| SC-SECRET-06 열쇠 파일 | 처음 켤 때 무작위 32바이트, 소유자 전용으로 만든 뒤 교체 | `server/secretbox.ts` `loadKey` |
| SC-AUDIT-01/02 감사 | `audit()` 덧붙이기만, UPDATE/DELETE 트리거로 막음 | `server/store.ts` |
| SC-FILE-01 정적 파일 | 4개 화이트리스트만(경로 조합 없음) | `server/app.ts` `STATIC` |
| SC-INPUT-03 입력 길이 | `str()` 길이 상한, 본문 64KB, JSON 만 | `server/app.ts` |
| SC-SAST-02 로그 | `console.log` 대신 `log` | `server/log.ts` |

## AI(외부 호출) 규칙

- `AI_DRAFTS=1` 일 때만. 이 PC 의 Claude Code CLI 를 도구 · MCP 전부 끈 채 빈 폴더에서 실행, 보드 비밀값 환경변수는 넘기지 않음(`childEnv`).
- 댓글 · 메모는 `<comment>` · `<notes>` 자료로만 넣고 꺾쇠를 바꿔 태그를 닫지 못하게 함. 결과는 검사(`checkReply`, `checkVideoDraft`)를 통과해야 쓰고, 올리기는 사람이 확인.

## 예외(security-exception)

| 규칙 | 위치 | 이유 · 대신 지키는 것 |
|---|---|---|
| SC-SAST-06 쿠키 Secure | `server/auth.ts` 로그인 쿠키 | localhost 또는 Tailscale 사설망의 http 로 열려 Secure 쿠키가 저장되지 않음. HttpOnly · SameSite=Lax · 세션 쿠키(만료 없음) · 서버 12시간 만료 · Origin/Host 검사 · CSRF 토큰으로 보완 |
| SC-NET-06 GET 으로 상태 변경 | `/oauth/callback` | OAuth 규약상 GET. state 를 로그인 세션에 묶고 10분 · 1회만, PKCE(S256)로 코드 가로채기 방지 |
