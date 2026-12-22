// HTTP 처리: 보안 머리말 · 접속 주소(Host) · 출처(Origin) · 로그인 · CSRF · 정적 파일 화이트리스트 · 경로표.
// 모든 /api 경로는 로그인이 기본이다. 로그인 없이 열리는 경로는 access:'public' 과 '# public:' 이유를 단다(SC-AUTHZ-01).
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Auth } from './auth.ts';
import { NetError } from './net.ts';
import { log } from './log.ts';

export class HttpError extends Error {
  readonly status: number; readonly code: string;
  constructor(status: number, code: string, message: string) { super(message); this.name = 'HttpError'; this.status = status; this.code = code; }
}

export interface Ctx {
  method: string; url: URL; ip: string; cookie: string | undefined;
  sessionKey: string | null; body: Record<string, unknown>; params: string[];
}
export interface Reply { status?: number; json?: unknown; redirect?: string; setCookie?: string }
export interface Route {
  method: 'GET' | 'POST';
  path: string | RegExp;
  access: 'public' | 'session';
  handler(c: Ctx): Promise<Reply> | Reply;
}

const MAX_BODY = 64 * 1024;

const STATIC: Record<string, [string, string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/charts.js': ['charts.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self'", "connect-src 'self'",
  // 영상 썸네일만 유튜브 이미지 서버에서(보는 사람 브라우저가 직접 받음)
  "img-src 'self' data: https://i.ytimg.com",
  "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'", "object-src 'none'",
].join('; ');

function baseHeaders(res: ServerResponse) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
}

function sendJson(res: ServerResponse, status: number, body: unknown, setCookie?: string) {
  const s = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  if (setCookie) res.setHeader('Set-Cookie', setCookie);
  res.end(s);
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.method !== 'POST') return {};
  const len = Number(req.headers['content-length'] ?? 0);
  if (len > MAX_BODY) throw new HttpError(413, 'TOO_LARGE', '보낸 내용이 너무 커요');
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    total += (c as Buffer).length;
    if (total > MAX_BODY) throw new HttpError(413, 'TOO_LARGE', '보낸 내용이 너무 커요');
    chunks.push(c as Buffer);
  }
  if (total === 0) return {};
  const ct = String(req.headers['content-type'] ?? '');
  if (!/^application\/json\b/i.test(ct)) throw new HttpError(415, 'JSON_ONLY', 'JSON 으로만 받아요');
  let v: unknown;
  try { v = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'BAD_JSON', '보낸 내용 형식이 틀렸어요'); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'BAD_JSON', '보낸 내용 형식이 틀렸어요');
  return v as Record<string, unknown>;
}

export interface AppDeps {
  auth: Auth;
  allowedOrigins: string[];
  publicDir: string;
  routes: Route[];
}

export function createApp(d: AppDeps) {
  const origins = new Set(d.allowedOrigins);
  const hosts = new Set(d.allowedOrigins.map(o => new URL(o).host));

  const core: Route[] = [
    // # public: 로그인 자체(비밀번호 확인 · 잠금은 auth 가 함)
    { method: 'POST', path: '/api/login', access: 'public', async handler(c) {
      const r = await d.auth.login(c.ip, c.body.password);
      if ('error' in r) throw new HttpError(r.status, r.error, r.status === 429 ? '여러 번 틀려서 10분 동안 막았어요' : '비밀번호가 맞지 않아요');
      log.info('로그인', { ip: c.ip });
      return { json: { ok: true }, setCookie: r.cookie };
    } },
    { method: 'POST', path: '/api/logout', access: 'session', handler(c) {
      return { json: { ok: true }, setCookie: d.auth.logout(c.cookie) };
    } },
    // # public: 로그인 여부만 알려 줌(로그인 안 됐으면 다른 정보 없음)
    { method: 'GET', path: '/api/me', access: 'public', handler(c) {
      if (!c.sessionKey) return { json: { loggedIn: false } };
      return { json: { loggedIn: true, csrf: d.auth.csrfToken(c.cookie) } };
    } },
  ];
  const routes = [...core, ...d.routes];

  function match(method: string, path: string): { route: Route; params: string[] } | null {
    for (const r of routes) {
      if (r.method !== method) continue;
      if (typeof r.path === 'string') { if (r.path === path) return { route: r, params: [] }; continue; }
      const m = r.path.exec(path);
      if (m) return { route: r, params: m.slice(1) };
    }
    return null;
  }

  return async function handle(req: IncomingMessage, res: ServerResponse) {
    baseHeaders(res);
    try {
      // 접속 주소 확인(DNS 리바인딩 막기): 허용한 출처의 호스트로 온 요청만
      const host = String(req.headers.host ?? '');
      if (!hosts.has(host)) throw new HttpError(421, 'BAD_HOST', '허용하지 않은 주소로 들어왔어요');
      const url = new URL(req.url ?? '/', 'http://' + host);
      const method = req.method ?? 'GET';

      if (method === 'GET' && STATIC[url.pathname]) {
        const [file, type] = STATIC[url.pathname];
        const buf = await readFile(join(d.publicDir, file));
        res.statusCode = 200;
        res.setHeader('Content-Type', type);
        res.setHeader('Cache-Control', 'no-cache');
        res.end(buf);
        return;
      }
      if (method === 'GET' && url.pathname === '/healthz') { // # public: 켜져 있는지만(내용 없음)
        sendJson(res, 200, { ok: true });
        return;
      }

      const m = match(method, url.pathname);
      if (!m) throw new HttpError(404, 'NOT_FOUND', '없는 주소예요');

      // 상태를 바꾸는 요청은 POST 만, 다른 사이트에서 온 것은 거부(SC-NET-06)
      if (method === 'POST') {
        const origin = req.headers.origin;
        if (origin !== undefined && !origins.has(String(origin))) throw new HttpError(403, 'BAD_ORIGIN', '다른 사이트에서 온 요청이라 막았어요');
      }
      const cookie = req.headers.cookie;
      const sessionKey = d.auth.sessionKey(cookie);
      if (m.route.access === 'session') {
        if (!sessionKey) throw new HttpError(401, 'LOGIN_REQUIRED', '로그인이 필요해요');
        if (method === 'POST' && !d.auth.checkCsrf(cookie, req.headers['x-csrf-token'])) throw new HttpError(403, 'BAD_CSRF', '화면을 새로 고친 뒤 다시 해 주세요');
      }
      const body = await readBody(req);
      const ip = req.socket.remoteAddress ?? 'unknown';
      const r = await m.route.handler({ method, url, ip, cookie, sessionKey, body, params: m.params });
      if (r.redirect) {
        if (!r.redirect.startsWith('/') || r.redirect.startsWith('//')) throw new Error('내부 주소로만 보냄');
        res.statusCode = r.status ?? 302;
        res.setHeader('Location', r.redirect);
        res.setHeader('Cache-Control', 'no-store');
        if (r.setCookie) res.setHeader('Set-Cookie', r.setCookie);
        res.end();
        return;
      }
      sendJson(res, r.status ?? 200, r.json ?? { ok: true }, r.setCookie);
    } catch (e) {
      if (res.headersSent) { res.destroy(); return; }
      if (e instanceof HttpError) {
        // 구글 · 서버 쪽 실패만 기록(메시지는 고정 문구 또는 정리된 구글 메시지 — 입력 원문 없음)
        if (e.status >= 500 || /^(GOOGLE_|NO_CHANNEL|QUOTA)/.test(e.code)) log.warn('요청 실패', { path: safePath(req.url), code: e.code, msg: e.message.slice(0, 300) });
        sendJson(res, e.status, { error: e.code, message: e.message });
        return;
      }
      if (e instanceof NetError) {
        log.warn('구글에 닿지 못함', { path: safePath(req.url), msg: e.message.slice(0, 200) });
        sendJson(res, 502, { error: 'GOOGLE_UNREACHABLE', message: e.message });
        return;
      }
      log.error('처리 중 오류', { name: (e as Error)?.name, msg: String((e as Error)?.message ?? '').slice(0, 200) });
      sendJson(res, 500, { error: 'INTERNAL', message: '서버에서 문제가 생겼어요(기록을 남겼어요)' });
    }
  };
}

/** 기록용 경로: 물음표 뒤(구글이 돌려준 code 등)는 버린다 */
export function safePath(u: string | undefined): string {
  return String(u ?? '').split('?')[0].replace(/[^\w/.-]/g, '').slice(0, 100);
}

/** 문자열 입력 꺼내기(길이 상한) */
export function str(body: Record<string, unknown>, key: string, max: number, required = true): string {
  const v = body[key];
  if (v === undefined || v === null || v === '') {
    if (required) throw new HttpError(400, 'MISSING', `${key} 가 비었어요`);
    return '';
  }
  if (typeof v !== 'string') throw new HttpError(400, 'BAD_INPUT', `${key} 형식이 틀렸어요`);
  if (v.length > max) throw new HttpError(400, 'TOO_LONG', `${key} 가 너무 길어요(${max}자까지)`);
  return v;
}
