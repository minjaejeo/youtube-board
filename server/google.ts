// 구글 연결(OAuth 2.0 웹 서버 방식 + PKCE)과 구글 API 호출.
// - state 는 로그인 세션에 묶고 10분 · 한 번만 쓸 수 있다. 토큰은 secretbox 로 암호화해 DB 에 둔다.
// - 토큰 · 비밀키 · 코드는 로그 · 오류 · 감사 기록에 넣지 않는다(SC-SECRET-02/03).
import { randomBytes, createHash } from 'node:crypto';
import type { DB } from './store.ts';
import { kvGet, kvSet, kvDel, addQuota } from './store.ts';
import type { SecretBox } from './secretbox.ts';
import type { GoogleClient } from './config.ts';
import { request, type FetchFn } from './net.ts';
import { HttpError } from './app.ts';

export const SCOPES = [
  'https://www.googleapis.com/auth/youtube.force-ssl',      // 댓글 답글 · 영상 글 고치기
  'https://www.googleapis.com/auth/yt-analytics.readonly',  // 조회수 · 시청 시간 통계
  'https://www.googleapis.com/auth/youtube.readonly',       // 통계 API 가 함께 요구
];
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const STATE_MS = 10 * 60_000;

interface Tokens { access: string; accessExp: number; refresh: string }
interface Stored { sealed: string; scope: string; connectedAt: number }

export interface Google {
  readonly configured: boolean;
  /** 연결 시작 주소(세션에 묶인 state · PKCE) */
  authUrl(sessionKey: string): string;
  /** 구글에서 돌아온 뒤: 코드 → 토큰 저장 */
  finish(sessionKey: string, q: URLSearchParams): Promise<void>;
  connected(): boolean;
  connectedAt(): number | null;
  /** 구글 API 호출(JSON). units: YouTube Data API 사용량(통계 API 는 0) */
  call<T = any>(url: string, init?: { method?: string; body?: unknown }, units?: number): Promise<T>;
  /** 연결 끊기: 구글에 토큰 취소 요청 + 이 PC 에서 삭제 */
  disconnect(): Promise<{ revoked: boolean }>;
}

const b64url = (b: Buffer) => b.toString('base64url');

function safeMsg(s: unknown) {
  return String(s ?? '').replace(/ya29\.[\w.-]+|1\/\/[\w.-]+/g, '[가림]').replace(/\s+/g, ' ').slice(0, 160);
}

/** 구글 API 오류 → 한국어 안내(HttpError) */
export function googleApiError(status: number, text: string): HttpError {
  let reason = '', message = '';
  try {
    const j = JSON.parse(text);
    reason = String(j?.error?.errors?.[0]?.reason ?? j?.error?.status ?? (typeof j?.error === 'string' ? j.error : '') ?? '');
    message = safeMsg(j?.error?.message ?? j?.error_description ?? '');
  } catch { message = ''; /* 본문이 JSON 이 아니면 상태 코드만 안내 */ }
  reason = reason.replace(/[^\w.-]/g, '').slice(0, 60);
  if (status === 401) return new HttpError(401, 'GOOGLE_AUTH', '구글 연결이 풀렸어요. ⚙️ 연결에서 다시 연결해 주세요');
  if (/quotaExceeded|dailyLimitExceeded|rateLimitExceeded|userRateLimitExceeded/.test(reason))
    return new HttpError(429, 'QUOTA', '오늘 유튜브 API 사용량을 다 썼어요(한국 시간 오후 4~5시에 다시 채워져요)');
  if (reason === 'insufficientPermissions' || /insufficient/i.test(message))
    return new HttpError(403, 'GOOGLE_SCOPE', '권한이 부족해요. 다시 연결할 때 모든 항목에 체크해 주세요');
  if (reason === 'commentsDisabled') return new HttpError(403, 'COMMENTS_DISABLED', '이 영상은 댓글이 꺼져 있어요');
  if (status === 404) return new HttpError(404, 'GOOGLE_NOT_FOUND', '유튜브에서 찾지 못했어요(지워졌을 수 있어요)');
  return new HttpError(502, 'GOOGLE_ERROR', `구글 오류 ${status}${reason ? ' ' + reason : ''}${message ? ': ' + message : ''}`);
}

export function createGoogle(o: {
  client: GoogleClient | null; redirectUri: string; fetchFn: FetchFn; db: DB; box: SecretBox; now?: () => number;
}): Google {
  const now = o.now ?? Date.now;
  const pending = new Map<string, { sessionKey: string; verifier: string; exp: number }>();
  let refreshing: Promise<Tokens> | null = null;

  const stored = () => kvGet<Stored>(o.db, 'google');
  function load(): Tokens {
    const s = stored();
    if (!s) throw new HttpError(409, 'NOT_CONNECTED', '아직 구글 연결 전이에요(⚙️ 연결)');
    return JSON.parse(o.box.open(s.sealed)) as Tokens;
  }
  function save(t: Tokens, scope: string, connectedAt: number) {
    kvSet(o.db, 'google', { sealed: o.box.seal(JSON.stringify(t)), scope, connectedAt } satisfies Stored, now());
  }
  function needClient(): GoogleClient {
    if (!o.client) throw new HttpError(409, 'NOT_CONFIGURED', '.env 에 GOOGLE_CLIENT_ID · GOOGLE_CLIENT_SECRET 이 없어요(README 참고)');
    return o.client;
  }

  async function tokenPost(form: Record<string, string>) {
    const r = await request(o.fetchFn, TOKEN_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString(),
    }, { maxBytes: 100_000 });
    let j: any = null;
    try { j = JSON.parse(r.text); } catch { j = null; /* 아래에서 실패로 처리 */ }
    return { status: r.status, j };
  }

  async function refresh(t: Tokens): Promise<Tokens> {
    const c = needClient();
    const r = await tokenPost({ client_id: c.clientId, client_secret: c.clientSecret, refresh_token: t.refresh, grant_type: 'refresh_token' });
    if (r.status !== 200 || typeof r.j?.access_token !== 'string') {
      if (r.j?.error === 'invalid_grant') {
        // 구글 쪽에서 취소됐거나 만료됨 → 이 PC 의 토큰도 지우고 다시 연결하게 함
        kvDel(o.db, 'google');
        throw new HttpError(401, 'GOOGLE_AUTH', '구글 연결이 만료됐어요. ⚙️ 연결에서 다시 연결해 주세요');
      }
      throw new HttpError(502, 'GOOGLE_ERROR', `구글 토큰 갱신 실패(${r.status})`);
    }
    const nt: Tokens = { access: r.j.access_token, accessExp: now() + Math.max(60, Number(r.j.expires_in) || 3600) * 1000, refresh: t.refresh };
    const s = stored();
    save(nt, s?.scope ?? '', s?.connectedAt ?? now());
    return nt;
  }
  async function token(force = false): Promise<string> {
    const t = load();
    if (!force && t.accessExp - 60_000 > now()) return t.access;
    refreshing ??= refresh(t).finally(() => { refreshing = null; });
    return (await refreshing).access;
  }

  return {
    configured: Boolean(o.client),

    authUrl(sessionKey) {
      const c = needClient();
      const t = now();
      for (const [k, v] of pending) if (v.exp < t) pending.delete(k);
      if (pending.size >= 20) pending.clear();
      const state = b64url(randomBytes(32));
      const verifier = b64url(randomBytes(48));
      pending.set(state, { sessionKey, verifier, exp: t + STATE_MS });
      const q = new URLSearchParams({
        client_id: c.clientId, redirect_uri: o.redirectUri, response_type: 'code', scope: SCOPES.join(' '),
        access_type: 'offline', prompt: 'consent', include_granted_scopes: 'false', state,
        code_challenge: b64url(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256',
      });
      return `${AUTH_URL}?${q}`;
    },

    async finish(sessionKey, q) {
      const c = needClient();
      const state = q.get('state') ?? '';
      const p = pending.get(state);
      pending.delete(state); // 한 번만
      if (!p || p.exp < now() || p.sessionKey !== sessionKey) throw new HttpError(400, 'BAD_STATE', '연결 요청이 만료됐거나 맞지 않아요. ⚙️ 연결에서 처음부터 다시 해 주세요');
      const err = q.get('error');
      if (err) throw new HttpError(400, 'GOOGLE_DENIED', err === 'access_denied' ? '구글 화면에서 연결을 취소했어요' : '구글이 연결을 거절했어요');
      const code = q.get('code') ?? '';
      if (!code || code.length > 2000) throw new HttpError(400, 'BAD_CODE', '구글이 보낸 값이 없어요');
      const r = await tokenPost({ code, client_id: c.clientId, client_secret: c.clientSecret, redirect_uri: o.redirectUri, grant_type: 'authorization_code', code_verifier: p.verifier });
      if (r.status !== 200 || typeof r.j?.access_token !== 'string') throw new HttpError(502, 'GOOGLE_ERROR', `구글 토큰 받기 실패(${r.status}${r.j?.error ? ' ' + String(r.j.error).replace(/[^\w.-]/g, '').slice(0, 40) : ''})`);
      const scope = String(r.j.scope ?? '');
      const granted = new Set(scope.split(/\s+/));
      const missing = SCOPES.filter(s => !granted.has(s));
      if (missing.length || typeof r.j.refresh_token !== 'string') {
        // 일부만 허용했으면 저장하지 않고 받은 토큰도 바로 취소
        await request(o.fetchFn, REVOKE_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: r.j.refresh_token ?? r.j.access_token }).toString() }, { maxBytes: 10_000 }).catch(() => undefined);
        throw new HttpError(400, 'GOOGLE_SCOPE', '구글 화면에서 모든 항목에 체크해야 해요. 다시 연결해 주세요');
      }
      save({ access: r.j.access_token, accessExp: now() + Math.max(60, Number(r.j.expires_in) || 3600) * 1000, refresh: r.j.refresh_token }, scope, now());
    },

    connected: () => stored() !== null,
    connectedAt: () => stored()?.connectedAt ?? null,

    async call(url, init = {}, units = 0) {
      if (units > 0) addQuota(o.db, units, now());
      const send = async (tok: string) => request(o.fetchFn, url, {
        method: init.method ?? 'GET',
        headers: { Authorization: `Bearer ${tok}`, Accept: 'application/json', ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      });
      let r = await send(await token());
      if (r.status === 401) r = await send(await token(true)); // 토큰이 막 만료된 경우 한 번만 새로 받아 다시
      if (r.status < 200 || r.status >= 300) throw googleApiError(r.status, r.text);
      if (!r.text) return {} as any;
      try { return JSON.parse(r.text); } catch { throw new HttpError(502, 'GOOGLE_ERROR', '구글 응답 형식이 이상해요'); }
    },

    async disconnect() {
      const s = stored();
      if (!s) return { revoked: false };
      let revoked = false;
      try {
        const t = JSON.parse(o.box.open(s.sealed)) as Tokens;
        const r = await request(o.fetchFn, REVOKE_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: t.refresh }).toString() }, { maxBytes: 10_000 });
        revoked = r.status === 200;
      } catch { revoked = false; /* 이 PC 에서는 아래에서 지움. 구글 쪽은 계정 설정에서 직접 끊게 안내 */ }
      kvDel(o.db, 'google');
      kvDel(o.db, 'channel');
      return { revoked };
    },
  };
}
