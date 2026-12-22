// 기능 경로표. 모두 로그인 필요(access:'session'), 예외는 구글에서 돌아오는 /oauth/callback 하나(안에서 세션을 직접 확인).
// 유튜브에 올리는 일(답글 올리기 · 영상 글 반영)은 '올리기 비밀번호'(채널 주인이 화면에서 정함, .env 에 없음)를 30분 안에 넣었어야 한다.
// 구글 연결 · 끊기는 로그인 비밀번호 재확인. 모두 감사 기록을 남긴다.
import type { Route, Ctx } from './app.ts';
import { HttpError, str } from './app.ts';
import type { Auth } from './auth.ts';
import { type PostPw, POST_PW_MIN, POST_PW_MAX } from './postpw.ts';
import type { Google } from './google.ts';
import type { DB } from './store.ts';
import { audit, recentAudit, quotaToday, kvGet, kvSet } from './store.ts';
import { fetchChannel, cachedChannel, syncVideos, cachedVideos, syncComments, postReply, updateVideoText, checkPatch, type Video } from './youtube.ts';
import { buildDashboard, cachedDashboard, RANGES } from './analytics.ts';
import { draftReply, draftVideo, checkReply, composeDescription, AiError, type AiRunner, type VideoDraft } from './ai.ts';
import { log } from './log.ts';

export interface RouteDeps {
  auth: Auth; google: Google; db: DB; ai: AiRunner | null; now: () => number;
  redirectUri: string; syncHours: number; postPw: PostPw;
}

const ID = /^[\w-]{6,80}$/;

export function featureRoutes(d: RouteDeps): Route[] {
  const { db, google: g, now } = d;

  function needStepUp(c: Ctx) {
    if (!c.sessionKey || !d.auth.recentlyConfirmed(c.sessionKey)) throw new HttpError(403, 'STEP_UP_REQUIRED', '중요한 일이라 비밀번호를 한 번 더 확인할게요');
  }
  /** 올리기 전: 올리기 비밀번호가 정해져 있고, 이 세션에서 30분 안에 넣었는지 */
  function needPost(c: Ctx) {
    if (!d.postPw.isSet()) throw new HttpError(403, 'POST_PW_NOT_SET', '⚙️ 연결 화면에서 올리기 비밀번호를 먼저 정해 주세요');
    if (!c.sessionKey || !d.auth.postUnlocked(c.sessionKey)) throw new HttpError(403, 'POST_UNLOCK_REQUIRED', '유튜브에 올리는 일이라 올리기 비밀번호를 넣어 주세요');
  }
  function needAi(): AiRunner {
    if (!d.ai) throw new HttpError(409, 'AI_OFF', 'AI 초안이 꺼져 있어요(.env AI_DRAFTS=1 로 켜기)');
    return d.ai;
  }
  async function aiCall<T>(f: () => Promise<T>): Promise<T> {
    try { return await f(); } catch (e) {
      if (e instanceof AiError) throw new HttpError(502, 'AI_FAILED', e.message);
      throw e;
    }
  }
  async function ensureChannel() {
    return cachedChannel(db) ?? fetchChannel(g, db, now());
  }
  /** 연결 직후 · 자동 새로 읽기: 채널 → 영상 → 댓글 → 대시보드(28일) */
  async function syncAll(reason: string) {
    const ch = await fetchChannel(g, db, now());
    await syncVideos(g, db, ch, now());
    const c = await syncComments(g, db, ch, now(), 1);
    await buildDashboard(g, db, 28, now());
    log.info('새로 읽기 끝', { reason, comments: c.seen, added: c.added });
    return c;
  }

  const commentRow = (id: string) => {
    const r = db.prepare('SELECT * FROM comments WHERE id=?').get(id) as Record<string, any> | undefined;
    if (!r) throw new HttpError(404, 'NOT_FOUND', '그 댓글이 없어요(새로 읽기 후 다시)');
    return r;
  };
  const videoFromCache = (id: string): Video => {
    const v = cachedVideos(db)?.list.find(x => x.id === id);
    if (!v) throw new HttpError(404, 'NOT_FOUND', '그 영상이 목록에 없어요(새로 읽기 후 다시)');
    return v;
  };
  const draftRow = (id: string) => db.prepare('SELECT * FROM video_drafts WHERE video_id=?').get(id) as Record<string, any> | undefined;
  let lastForce = 0;

  return [
    { method: 'GET', path: '/api/status', access: 'session', handler(c) {
      return { json: {
        google: { configured: g.configured, connected: g.connected(), connectedAt: g.connectedAt(), redirectUri: d.redirectUri },
        channel: cachedChannel(db),
        quota: { today: quotaToday(db, now()), limit: 10_000 },
        ai: { enabled: Boolean(d.ai) },
        post: { set: d.postPw.isSet(), unlocked: Boolean(c.sessionKey && d.auth.postUnlocked(c.sessionKey)) },
        sync: { hours: d.syncHours, videosAt: cachedVideos(db)?.at ?? null, commentsAt: kvGet<number>(db, 'comments_synced'), dashboardAt: cachedDashboard(db, 28)?.fetchedAt ?? null },
        style: kvGet<string>(db, 'style') ?? '',
      } };
    } },

    // 비밀번호 재확인(30분 유효)
    { method: 'POST', path: '/api/step-up', access: 'session', async handler(c) {
      const r = await d.auth.confirm(c.ip, c.sessionKey!, c.body.password);
      if (r === 'locked') throw new HttpError(429, 'TOO_MANY_ATTEMPTS', '여러 번 틀려서 10분 동안 막았어요');
      if (!r) { audit(db, 'step_up', false, { ip: c.ip }, now()); throw new HttpError(401, 'INVALID_PASSWORD', '비밀번호가 맞지 않아요'); }
      return { json: { ok: true } };
    } },

    // 올리기 비밀번호 넣기(30분 유효) — 로그인 비밀번호로는 열리지 않음
    { method: 'POST', path: '/api/post-unlock', access: 'session', async handler(c) {
      if (!d.postPw.isSet()) throw new HttpError(403, 'POST_PW_NOT_SET', '⚙️ 연결 화면에서 올리기 비밀번호를 먼저 정해 주세요');
      const r = await d.auth.unlockPost(c.ip, c.sessionKey!, c.body.password, pw => d.postPw.verify(pw));
      if (r === 'locked') throw new HttpError(429, 'TOO_MANY_ATTEMPTS', '여러 번 틀려서 10분 동안 막았어요');
      if (!r) { audit(db, 'post_unlock', false, { ip: c.ip }, now()); throw new HttpError(401, 'INVALID_PASSWORD', '올리기 비밀번호가 맞지 않아요'); }
      return { json: { ok: true } };
    } },
    // 올리기 비밀번호 정하기 · 바꾸기. 처음: 로그인 비밀번호 재확인. 바꾸기: 지금 올리기 비밀번호가 필요(로그인 비밀번호로는 못 바꿈).
    { method: 'POST', path: '/api/post-password', access: 'session', async handler(c) {
      const next = str(c.body, 'next', POST_PW_MAX);
      if (next.length < POST_PW_MIN) throw new HttpError(400, 'BAD_INPUT', `올리기 비밀번호는 ${POST_PW_MIN}자 이상으로 정해 주세요`);
      const wasSet = d.postPw.isSet();
      if (wasSet) {
        const r = await d.auth.unlockPost(c.ip, c.sessionKey!, c.body.old, pw => d.postPw.verify(pw));
        if (r === 'locked') throw new HttpError(429, 'TOO_MANY_ATTEMPTS', '여러 번 틀려서 10분 동안 막았어요');
        if (!r) { audit(db, 'post_pw_set', false, { ip: c.ip }, now()); throw new HttpError(401, 'INVALID_PASSWORD', '지금 올리기 비밀번호가 맞지 않아요'); }
      } else {
        needStepUp(c);
      }
      if (await d.auth.sameAsLogin(next)) throw new HttpError(400, 'SAME_AS_LOGIN', '로그인 비밀번호와 다르게 정해 주세요');
      await d.postPw.set(next);
      audit(db, 'post_pw_set', true, { first: !wasSet }, now());
      return { json: { ok: true } };
    } },

    { method: 'POST', path: '/api/google/connect', access: 'session', handler(c) {
      needStepUp(c);
      const url = g.authUrl(c.sessionKey!);
      audit(db, 'google_connect_start', true, {}, now());
      return { json: { url } };
    } },
    // # public: 구글 로그인 화면에서 돌아오는 주소. 로그인 세션 · 세션에 묶인 state · PKCE 를 안에서 확인한다.
    // security-exception SC-NET-06: OAuth 규약상 GET 으로 돌아온다. state(세션 묶음 · 10분 · 1회)로 다른 사이트 위조를 막는다.
    { method: 'GET', path: '/oauth/callback', access: 'public', async handler(c) {
      if (!c.sessionKey) return { redirect: '/?connect=login#settings' };
      try {
        await g.finish(c.sessionKey, c.url.searchParams);
      } catch (e) {
        const code = e instanceof HttpError ? e.code : 'ERROR';
        audit(db, 'google_connect', false, { code }, now());
        return { redirect: `/?connect=${encodeURIComponent(code)}#settings` };
      }
      audit(db, 'google_connect', true, {}, now());
      try { await syncAll('connect'); } catch (e) { log.warn('연결 직후 읽기 실패', { code: e instanceof HttpError ? e.code : (e as Error)?.name, msg: e instanceof HttpError ? e.message.slice(0, 300) : undefined }); }
      return { redirect: '/?connect=ok#settings' };
    } },
    { method: 'POST', path: '/api/google/disconnect', access: 'session', async handler(c) {
      needStepUp(c);
      const r = await g.disconnect();
      audit(db, 'google_disconnect', true, { revoked: r.revoked }, now());
      return { json: r };
    } },

    { method: 'POST', path: '/api/sync', access: 'session', async handler() {
      const r = await syncAll('manual');
      return { json: { ok: true, comments: r } };
    } },

    { method: 'GET', path: '/api/dashboard', access: 'session', async handler(c) {
      const days = Number(c.url.searchParams.get('days') ?? 28);
      if (!RANGES.includes(days as (typeof RANGES)[number])) throw new HttpError(400, 'BAD_RANGE', '기간은 7 · 28 · 90 · 365일 중에서');
      const cached = cachedDashboard(db, days);
      const force = c.url.searchParams.get('force') === '1';
      const fresh = cached && now() - cached.fetchedAt < Math.max(1, d.syncHours || 6) * 3600e3;
      if (cached && (fresh && !force || force && now() - lastForce < 60_000)) return { json: { dashboard: cached, cached: true } };
      if (!g.connected()) return { json: { dashboard: cached ?? null, cached: true } };
      if (force) lastForce = now();
      if (!cachedChannel(db)) await fetchChannel(g, db, now());
      return { json: { dashboard: await buildDashboard(g, db, days, now()), cached: false } };
    } },

    // ── 댓글 ──
    { method: 'GET', path: '/api/comments', access: 'session', handler(c) {
      const view = c.url.searchParams.get('view') === 'all' ? 'all' : 'open';
      const rows = db.prepare(`SELECT id, video_id, video_title, author, text, published_at, like_count, reply_count, owner_replied, draft, posted_text, posted_at, done
        FROM comments ${view === 'open' ? 'WHERE done=0 AND owner_replied=0' : ''} ORDER BY published_at DESC LIMIT 200`).all();
      const open = (db.prepare('SELECT COUNT(*) AS n FROM comments WHERE done=0 AND owner_replied=0').get() as { n: number }).n;
      return { json: { view, open, syncedAt: kvGet<number>(db, 'comments_synced'), rows } };
    } },
    { method: 'POST', path: '/api/comments/sync', access: 'session', async handler() {
      const ch = await ensureChannel();
      if (!cachedVideos(db)) await syncVideos(g, db, ch, now());
      return { json: await syncComments(g, db, ch, now(), 2) };
    } },
    { method: 'POST', path: /^\/api\/comments\/([\w-]{6,80})\/draft$/, access: 'session', async handler(c) {
      const run = needAi();
      const r = commentRow(c.params[0]);
      const out = await aiCall(() => draftReply(run, { videoTitle: r.video_title, author: r.author, text: r.text }, kvGet<string>(db, 'style') ?? ''));
      if (out.reply) db.prepare('UPDATE comments SET draft=?, draft_at=? WHERE id=?').run(out.reply, now(), r.id);
      return { json: out };
    } },
    { method: 'POST', path: /^\/api\/comments\/([\w-]{6,80})\/reply$/, access: 'session', async handler(c) {
      needPost(c);
      if (c.body.confirm !== true) throw new HttpError(400, 'CONFIRM_REQUIRED', '올리기 확인이 필요해요');
      const r = commentRow(c.params[0]);
      if (r.posted_at) throw new HttpError(409, 'ALREADY_POSTED', '이 댓글에는 이미 보드에서 답글을 올렸어요');
      const text = str(c.body, 'text', 500).trim();
      const errs = checkReply(text);
      if (errs.length) throw new HttpError(400, 'BAD_INPUT', errs.join(' · '));
      try {
        const id = await postReply(g, r.id, text);
        db.prepare('UPDATE comments SET posted_text=?, posted_at=?, owner_replied=1, done=1 WHERE id=?').run(text, now(), r.id);
        audit(db, 'reply_post', true, { comment: r.id, video: r.video_id, reply: id, chars: [...text].length }, now());
        return { json: { ok: true, id } };
      } catch (e) {
        audit(db, 'reply_post', false, { comment: r.id, video: r.video_id, code: e instanceof HttpError ? e.code : 'ERROR' }, now());
        throw e;
      }
    } },
    { method: 'POST', path: /^\/api\/comments\/([\w-]{6,80})\/done$/, access: 'session', handler(c) {
      const r = commentRow(c.params[0]);
      db.prepare('UPDATE comments SET done=? WHERE id=?').run(c.body.done === false ? 0 : 1, r.id);
      return { json: { ok: true } };
    } },

    // ── 영상 글 ──
    { method: 'GET', path: '/api/videos', access: 'session', async handler(c) {
      let v = cachedVideos(db);
      if ((!v || c.url.searchParams.get('force') === '1') && g.connected()) await syncVideos(g, db, await ensureChannel(), now());
      v = cachedVideos(db);
      const drafts = new Set((db.prepare('SELECT video_id FROM video_drafts').all() as { video_id: string }[]).map(x => x.video_id));
      return { json: { at: v?.at ?? null, list: (v?.list ?? []).map(x => ({ ...x, description: undefined, hasDraft: drafts.has(x.id) })) } };
    } },
    { method: 'GET', path: /^\/api\/videos\/([\w-]{6,20})$/, access: 'session', handler(c) {
      const v = videoFromCache(c.params[0]);
      const dr = draftRow(v.id);
      return { json: { video: v, draft: dr ? { ...dr, tags: JSON.parse(dr.tags || '[]'), ai: dr.ai ? JSON.parse(dr.ai) : null } : null } };
    } },
    { method: 'POST', path: /^\/api\/videos\/([\w-]{6,20})\/draft$/, access: 'session', async handler(c) {
      const run = needAi();
      const v = videoFromCache(c.params[0]);
      const notes = str(c.body, 'notes', 3000, false);
      const sponsored = c.body.sponsored === true;
      const out: VideoDraft = await aiCall(() => draftVideo(run, v, notes));
      db.prepare(`INSERT INTO video_drafts(video_id, notes, sponsored, ai, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(video_id) DO UPDATE SET notes=excluded.notes, sponsored=excluded.sponsored, ai=excluded.ai, updated_at=excluded.updated_at`)
        .run(v.id, notes, sponsored ? 1 : 0, JSON.stringify(out), now());
      return { json: { ai: out, composed: composeDescription(out, sponsored) } };
    } },
    { method: 'POST', path: /^\/api\/videos\/([\w-]{6,20})\/save$/, access: 'session', handler(c) {
      const v = videoFromCache(c.params[0]);
      const p = readPatch(c);
      const errs = checkPatch({ ...p, publishAt: undefined }, now());
      if (errs.length) throw new HttpError(400, 'BAD_INPUT', errs.join(' · '));
      db.prepare(`INSERT INTO video_drafts(video_id, notes, sponsored, title, description, tags, publish_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(video_id) DO UPDATE SET notes=excluded.notes, sponsored=excluded.sponsored, title=excluded.title, description=excluded.description, tags=excluded.tags, publish_at=excluded.publish_at, updated_at=excluded.updated_at`)
        .run(v.id, str(c.body, 'notes', 3000, false), c.body.sponsored === true ? 1 : 0, p.title ?? '', p.description ?? '', JSON.stringify(p.tags ?? []), p.publishAt ? Date.parse(p.publishAt) : null, now());
      return { json: { ok: true } };
    } },
    { method: 'POST', path: /^\/api\/videos\/([\w-]{6,20})\/apply$/, access: 'session', async handler(c) {
      needPost(c);
      if (c.body.confirm !== true) throw new HttpError(400, 'CONFIRM_REQUIRED', '반영 확인이 필요해요');
      const v = videoFromCache(c.params[0]);
      const p = readPatch(c);
      try {
        const out = await updateVideoText(g, v.id, p, now());
        db.prepare('UPDATE video_drafts SET applied_at=? WHERE video_id=?').run(now(), v.id);
        const cache = cachedVideos(db);
        if (cache) kvSet(db, 'videos', { at: cache.at, list: cache.list.map(x => x.id === v.id ? { ...x, title: out.title, description: out.description, tags: out.tags, publishAt: out.publishAt ?? x.publishAt } : x) }, now());
        audit(db, 'video_update', true, { video: v.id, title: p.title !== undefined, description: p.description !== undefined, tags: p.tags !== undefined, schedule: p.publishAt !== undefined }, now());
        return { json: { ok: true } };
      } catch (e) {
        audit(db, 'video_update', false, { video: v.id, code: e instanceof HttpError ? e.code : 'ERROR' }, now());
        throw e;
      }
    } },

    // ── 설정 · 기록 ──
    { method: 'POST', path: '/api/settings/style', access: 'session', handler(c) {
      kvSet(db, 'style', str(c.body, 'style', 300, false).trim(), now());
      return { json: { ok: true } };
    } },
    { method: 'GET', path: '/api/audit', access: 'session', handler() {
      return { json: { rows: recentAudit(db, 30) } };
    } },
  ];

  function readPatch(c: Ctx) {
    const p: { title?: string; description?: string; tags?: string[]; publishAt?: string } = {};
    if (c.body.title !== undefined) p.title = str(c.body, 'title', 200).trim();
    if (c.body.description !== undefined) p.description = str(c.body, 'description', 6000, false);
    if (c.body.tags !== undefined) {
      if (!Array.isArray(c.body.tags) || c.body.tags.length > 60 || c.body.tags.some(t => typeof t !== 'string' || t.length > 100)) throw new HttpError(400, 'BAD_INPUT', '태그 형식이 틀렸어요');
      p.tags = (c.body.tags as string[]).map(t => t.trim()).filter(Boolean);
    }
    if (c.body.publishAt !== undefined && c.body.publishAt !== null && c.body.publishAt !== '') p.publishAt = str(c.body, 'publishAt', 40);
    return p;
  }
}

/** 자동 새로 읽기(SYNC_HOURS 마다). 실패해도 서버는 계속 */
export function startAutoSync(d: RouteDeps & { routes: Route[] }) {
  if (!d.syncHours) return () => undefined;
  const ms = d.syncHours * 3600e3;
  let stopped = false, timer: NodeJS.Timeout | null = null;
  const tick = async () => {
    if (stopped) return;
    try {
      if (d.google.connected()) {
        const sync = d.routes.find(r => r.path === '/api/sync');
        await sync?.handler({ method: 'POST', url: new URL('http://localhost/api/sync'), ip: 'timer', cookie: undefined, sessionKey: null, body: {}, params: [] });
      }
    } catch (e) {
      log.warn('자동 새로 읽기 실패', { code: e instanceof HttpError ? e.code : (e as Error)?.name, msg: e instanceof HttpError ? e.message.slice(0, 300) : undefined });
    }
    if (!stopped) timer = setTimeout(tick, ms);
  };
  timer = setTimeout(tick, 60_000); // 켠 뒤 1분 후 첫 읽기
  return () => { stopped = true; if (timer) clearTimeout(timer); };
}
