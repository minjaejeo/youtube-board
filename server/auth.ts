// 로그인 · 세션 · CSRF. 사용자는 채널 주인 한 명(로그인 비밀번호 + 올리기 비밀번호는 postpw.ts).
// - 비밀번호는 켤 때 무작위 솔트로 scrypt 해시만 메모리에 두고, 확인도 scrypt + 같은 시간 비교(SC-AUTH-11).
// - 로그인 · 재확인(step-up) 모두 같은 실패 횟수 · 잠금을 거친다(SC-AUTH-01). 접속 주소는 소켓 주소만 쓴다(SC-NET-01).
// - 세션은 서버를 다시 켜면 사라진다(다시 로그인). 세션 id 는 해시만 보관.
import { randomBytes, scrypt as scryptCb, timingSafeEqual, createHash, createHmac } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export const COOKIE = 'ytb_sid';
const SESSION_MS = 12 * 3600_000;
const STEP_UP_MS = 30 * 60_000;
const MAX_FAILS = 5, LOCK_MS = 10 * 60_000;
const GLOBAL_MAX_FAILS = 20;

export interface Auth {
  login(ip: string, password: unknown): Promise<{ cookie: string } | { error: string; status: number }>;
  /** 중요 기능 전에 비밀번호 다시 확인(로그인과 같은 잠금 규칙). 맞으면 이 세션에 30분 동안 '최근 확인' 표시 */
  confirm(ip: string, sessionKey: string, password: unknown): Promise<boolean | 'locked'>;
  /** 최근 30분 안에 비밀번호를 다시 확인했는지(구글 연결 · 끊기, 올리기 비밀번호 처음 정하기 전에 봄) */
  recentlyConfirmed(sessionKey: string): boolean;
  /** 올리기 비밀번호 확인(로그인과 같은 실패 횟수 · 잠금). 맞으면 이 세션에 30분 동안 '올리기 열림' */
  unlockPost(ip: string, sessionKey: string, password: unknown, verify: (pw: string) => Promise<boolean>): Promise<boolean | 'locked'>;
  /** 최근 30분 안에 올리기 비밀번호를 넣었는지(답글 올리기 · 영상 글 반영 전에 봄) */
  postUnlocked(sessionKey: string): boolean;
  /** 로그인 비밀번호와 같은 값인지(올리기 비밀번호를 정할 때 막기 — 실패 횟수에는 넣지 않음) */
  sameAsLogin(password: string): Promise<boolean>;
  sessionKey(cookieHeader: string | undefined): string | null;
  csrfToken(cookieHeader: string | undefined): string | null;
  checkCsrf(cookieHeader: string | undefined, token: unknown): boolean;
  logout(cookieHeader: string | undefined): string;
}

export function parseCookie(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

export async function createAuth(password: string, now: () => number = Date.now): Promise<Auth> {
  const salt = randomBytes(16);
  const pwHash = await scrypt(password, salt, 32);
  const csrfSecret = randomBytes(32);
  const sessions = new Map<string, { exp: number; stepUp: number; post: number }>();
  const fails = new Map<string, { n: number; until: number }>();
  let global = { n: 0, since: now(), until: 0 };
  // 세션 id 해시(무결성 · 조회용, 비밀번호 해시 아님)
  const sidKey = (sid: string) => createHash('sha256').update(sid).digest('hex');

  function locked(ip: string) {
    const t = now();
    if (global.until > t) return true;
    const f = fails.get(ip);
    return Boolean(f && f.until > t);
  }
  function fail(ip: string) {
    const t = now();
    const f = fails.get(ip);
    const n = (f && f.until && f.until <= t ? 0 : f?.n ?? 0) + 1;
    fails.set(ip, { n, until: n >= MAX_FAILS ? t + LOCK_MS : 0 });
    if (t - global.since > LOCK_MS) global = { n: 0, since: t, until: 0 };
    global.n++;
    if (global.n >= GLOBAL_MAX_FAILS) global.until = t + LOCK_MS;
    if (fails.size > 1000) fails.clear(); // 상한(메모리) — 잠금은 전체 잠금이 계속 지킴
  }
  const isLogin = async (pw: string) => timingSafeEqual(await scrypt(pw, salt, 32), pwHash);
  /** 비밀번호 확인 + 실패 횟수 · 잠금(로그인 · 재확인 · 올리기 비밀번호 모두 이것을 거침) */
  async function check(ip: string, input: unknown, verify: (pw: string) => Promise<boolean> = isLogin): Promise<boolean | 'locked'> {
    if (locked(ip)) return 'locked';
    if (typeof input !== 'string' || input.length > 200) { fail(ip); return false; }
    let ok = false;
    try { ok = await verify(input); } catch { ok = false; }
    if (!ok) { fail(ip); return false; }
    fails.delete(ip);
    return true;
  }
  function sessionKey(cookieHeader: string | undefined) {
    const sid = parseCookie(cookieHeader)[COOKIE];
    if (!sid || sid.length > 100) return null;
    const k = sidKey(sid), s = sessions.get(k);
    if (!s) return null;
    if (s.exp < now()) { sessions.delete(k); return null; }
    return k;
  }
  function csrfFor(k: string) { return createHmac('sha256', csrfSecret).update(k).digest('hex'); }

  return {
    async login(ip, password) {
      const r = await check(ip, password);
      if (r === 'locked') return { error: 'TOO_MANY_ATTEMPTS', status: 429 };
      if (!r) return { error: 'INVALID_PASSWORD', status: 401 };
      const sid = randomBytes(32).toString('base64url');
      sessions.set(sidKey(sid), { exp: now() + SESSION_MS, stepUp: 0, post: 0 });
      for (const [k, v] of sessions) if (v.exp < now()) sessions.delete(k);
      // 세션 쿠키(만료 없음 → 브라우저를 닫으면 사라짐, 서버 쪽 12시간 만료). SameSite=Lax: 구글 로그인 뒤 돌아오는 이동에도 쿠키가 실려야 함.
      // security-exception SC-SAST-06: Secure 를 붙이지 않음 — 이 보드는 localhost 또는 Tailscale(암호화된 사설망) 안의 http 로 열려
      //   Secure 쿠키는 저장되지 않는다. 대신 HttpOnly · SameSite · 같은 출처 검사 · CSRF 토큰으로 지킨다.
      return { cookie: `${COOKIE}=${sid}; HttpOnly; SameSite=Lax; Path=/` };
    },
    async confirm(ip, sessionKey, password) {
      const r = await check(ip, password);
      const s = sessions.get(sessionKey);
      if (r === true && s) s.stepUp = now() + STEP_UP_MS;
      return r === true ? Boolean(s) : r;
    },
    recentlyConfirmed(sessionKey) {
      const s = sessions.get(sessionKey);
      return Boolean(s && s.exp > now() && s.stepUp > now());
    },
    async unlockPost(ip, sessionKey, password, verify) {
      const r = await check(ip, password, verify);
      const s = sessions.get(sessionKey);
      if (r === true && s) s.post = now() + STEP_UP_MS;
      return r === true ? Boolean(s) : r;
    },
    postUnlocked(sessionKey) {
      const s = sessions.get(sessionKey);
      return Boolean(s && s.exp > now() && s.post > now());
    },
    async sameAsLogin(password) {
      return typeof password === 'string' && password.length <= 200 && isLogin(password);
    },
    sessionKey,
    csrfToken(cookieHeader) { const k = sessionKey(cookieHeader); return k ? csrfFor(k) : null; },
    checkCsrf(cookieHeader, token) {
      const k = sessionKey(cookieHeader);
      if (!k || typeof token !== 'string' || token.length !== 64) return false;
      return timingSafeEqual(Buffer.from(csrfFor(k)), Buffer.from(token));
    },
    logout(cookieHeader) {
      const k = sessionKey(cookieHeader);
      if (k) sessions.delete(k);
      return `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
    },
  };
}
