// 설정 읽기. 꼭 필요한 값이 없거나 형식이 틀리면 서버를 켜지 않는다(SC-SECRET-01, SC-BASE-04).
import { join, resolve } from 'node:path';

export interface GoogleClient { clientId: string; clientSecret: string }

export interface Config {
  host: string;
  port: number;
  /** 로그인 비밀번호(.env BOARD_PASSWORD, 12자 이상). 값은 어디에도 출력하지 않는다 */
  password: string;
  /** 구글 연결 열쇠. 없으면 보드는 켜지고 '연결 준비 안 됨'으로 보인다 */
  google: GoogleClient | null;
  /** 구글 로그인 뒤 돌아올 주소. 구글 규칙상 http 는 localhost / 127.0.0.1 만 된다 */
  redirectUri: string;
  /** 데이터 폴더(DB · 암호화 열쇠 파일) */
  dataDir: string;
  /** AI 초안(이 PC 의 Claude Code 로그인 사용). 외부 호출이라 AI_DRAFTS=1 일 때만 */
  ai: { enabled: boolean; bin: string; model: string | null; timeoutMs: number };
  /** 통계 자동 새로 읽기 간격(시간). 0 이면 자동으로 읽지 않음 */
  syncHours: number;
  /** 요청을 받아 줄 출처(Origin). 기본은 이 PC(localhost · 127.0.0.1). 휴대폰은 Tailscale 주소를 BOARD_ALLOWED_ORIGINS 에 */
  allowedOrigins: string[];
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

function isLoopbackRedirect(u: URL) {
  return u.protocol === 'http:' && LOOPBACK.has(u.hostname.replace(/^\[|\]$/g, ''));
}

export function loadConfig(env: Record<string, string | undefined>, root: string): Config {
  const host = (env.BOARD_HOST ?? '127.0.0.1').trim();
  if (!/^[\w.:-]{1,253}$/.test(host)) throw new Error('BOARD_HOST 형식이 올바르지 않습니다');
  const port = Number(env.BOARD_PORT ?? 5180);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('BOARD_PORT 는 1024~65535 사이 숫자여야 합니다');

  const password = env.BOARD_PASSWORD ?? '';
  if (password.length < 12) throw new Error('BOARD_PASSWORD(12자 이상)가 없어 서버를 켜지 않습니다. .env 를 확인하세요');

  const id = (env.GOOGLE_CLIENT_ID ?? '').trim(), secret = (env.GOOGLE_CLIENT_SECRET ?? '').trim();
  if (Boolean(id) !== Boolean(secret)) throw new Error('GOOGLE_CLIENT_ID 와 GOOGLE_CLIENT_SECRET 은 둘 다 넣거나 둘 다 비워 두세요');
  if (id && !/^[\w.-]{10,200}\.apps\.googleusercontent\.com$/.test(id)) throw new Error('GOOGLE_CLIENT_ID 형식이 올바르지 않습니다');
  if (secret && !/^[\w-]{10,200}$/.test(secret)) throw new Error('GOOGLE_CLIENT_SECRET 형식이 올바르지 않습니다');

  const redirectUri = (env.OAUTH_REDIRECT_URI ?? `http://localhost:${port}/oauth/callback`).trim();
  let ru: URL;
  try { ru = new URL(redirectUri); } catch { throw new Error('OAUTH_REDIRECT_URI 형식이 올바르지 않습니다'); }
  if (!(ru.protocol === 'https:' || isLoopbackRedirect(ru)) || ru.pathname !== '/oauth/callback' || ru.search || ru.hash)
    throw new Error('OAUTH_REDIRECT_URI 는 https 주소이거나 http://localhost:포트/oauth/callback 이어야 합니다');

  const aiTimeout = Number(env.AI_TIMEOUT_MS ?? 120_000);
  const model = (env.AI_MODEL ?? '').trim();
  if (model && !/^[\w.:-]{1,80}$/.test(model)) throw new Error('AI_MODEL 형식이 올바르지 않습니다');
  const bin = (env.AI_BIN ?? 'claude').trim();
  if (!/^[\w.:\\/ -]{1,260}$/.test(bin)) throw new Error('AI_BIN 형식이 올바르지 않습니다');

  const syncHours = Number(env.SYNC_HOURS ?? 6);
  if (!Number.isFinite(syncHours) || syncHours < 0 || syncHours > 168) throw new Error('SYNC_HOURS 는 0~168 사이 숫자여야 합니다');

  const extra = (env.BOARD_ALLOWED_ORIGINS ?? '').split(',').map(x => x.trim()).filter(Boolean);
  for (const o of extra) if (!/^https?:\/\/[^/\s]{1,200}$/.test(o)) throw new Error('BOARD_ALLOWED_ORIGINS 형식 오류(예: https://내-pc.꼬리.ts.net:8443)');
  const allowedOrigins = [`http://127.0.0.1:${port}`, `http://localhost:${port}`, ...extra];

  return {
    host, port, password, allowedOrigins,
    google: id ? { clientId: id, clientSecret: secret } : null,
    redirectUri,
    dataDir: resolve(env.BOARD_DATA_DIR ? env.BOARD_DATA_DIR : join(root, 'var')),
    ai: { enabled: env.AI_DRAFTS === '1', bin, model: model || null, timeoutMs: Number.isFinite(aiTimeout) && aiTimeout >= 10_000 ? aiTimeout : 120_000 },
    syncHours,
  };
}

/** 외부 접속 주소(127.0.0.1 이 아님)로 열 때 같이 볼 안내. 비밀번호는 위에서 이미 필수 */
export function isLoopbackHost(host: string) { return LOOPBACK.has(host); }
