# 유튜브 보드 규칙

- 작업 폴더(이 저장소) 밖은 건드리지 않는다.
- 네트워크 · 외부 서비스 호출(구글 · 유튜브 실제 API, 웹 검색 등) 전에 대표 결정을 받는다. 시험은 가짜 fetch · 가짜 AI 로만 한다.
- 비밀값(.env, var/secret.key, DB 안 토큰)은 출력 · 커밋하지 않는다. .env 는 '채워짐/비었음'만 확인한다.
- 유튜브에 쓰는 일(답글 올리기 · 영상 글 반영)은 앱 화면에서 사람이 확인해야만 일어나게 둔다. 자동 올리기 · 영상 업로드 · 삭제 · 광고 기능은 만들지 않는다.
- **올리기 권한은 채널 주인만** 가진다. Claude 는 올리기 경로(`/api/comments/*/reply`, `/api/videos/*/apply`, `/api/post-unlock`, `/api/post-password`)를 부르지 않고, 올리기 비밀번호를 정하거나 `var/post-password.json` 을 지우지 않으며, 저장된 구글 토큰으로 유튜브를 직접 부르지 않는다. Claude 는 읽기 확인과 초안까지만 한다.
- 이 채널은 개인 채널(일상 · 맛집)이다. 다른 사업 · 다른 보드의 데이터와 섞지 않는다(링크 버튼으로만 오간다).
- 저장소는 공개(public)다. 커밋 이메일은 GitHub noreply 를 쓰고, 개인 정보 · 채널 데이터 · 화면 캡처를 올리지 않는다.
- 보고는 한국어, 쉬운 말로.
- 보안 규칙은 docs/security/secure-coding-project.md 를 따른다.
- 시험: `node --test --test-concurrency=1 "test/*.test.ts"`
