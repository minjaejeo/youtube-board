// YouTube Data API v3: 채널 · 최근 영상 · 댓글 읽기 · 답글 달기 · 영상 글(제목 · 설명 · 태그 · 예약 공개) 고치기.
// 사용량(하루 10,000): 목록 읽기 1, 답글 50, 영상 고치기 50. 고치기 전에는 반드시 현재 값을 읽어 합친다
// (videos.update 는 빠뜨린 칸을 지우거나 기본값으로 되돌리기 때문).
import type { Google } from './google.ts';
import type { DB } from './store.ts';
import { kvGet, kvSet } from './store.ts';
import { HttpError } from './app.ts';

const API = 'https://www.googleapis.com/youtube/v3/';

export interface Channel {
  id: string; title: string; customUrl: string; uploads: string; thumb: string;
  subscribers: number | null; views: number; videoCount: number; checkedAt: number;
}
export interface Video {
  id: string; title: string; description: string; tags: string[]; categoryId: string;
  privacyStatus: string; publishAt: string | null; publishedAt: string; durationSec: number;
  views: number; likes: number; comments: number; thumb: string;
}

const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** ISO 8601 기간(PT1H2M3S) → 초 */
export function isoDurationSec(s: string): number {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(String(s ?? ''));
  if (!m) return 0;
  return n(m[1]) * 86400 + n(m[2]) * 3600 + n(m[3]) * 60 + n(m[4]);
}

export async function fetchChannel(g: Google, db: DB, now: number): Promise<Channel> {
  const j = await g.call(`${API}channels?part=snippet,contentDetails,statistics&mine=true`, {}, 1);
  const it = j?.items?.[0];
  if (!it) throw new HttpError(404, 'NO_CHANNEL', '이 구글 계정에 유튜브 채널이 없어요(채널이 있는 계정으로 다시 연결)');
  const ch: Channel = {
    id: String(it.id), title: String(it.snippet?.title ?? ''), customUrl: String(it.snippet?.customUrl ?? ''),
    uploads: String(it.contentDetails?.relatedPlaylists?.uploads ?? ''),
    thumb: String(it.snippet?.thumbnails?.default?.url ?? ''),
    subscribers: it.statistics?.hiddenSubscriberCount ? null : n(it.statistics?.subscriberCount),
    views: n(it.statistics?.viewCount), videoCount: n(it.statistics?.videoCount), checkedAt: now,
  };
  kvSet(db, 'channel', ch, now);
  return ch;
}
export const cachedChannel = (db: DB) => kvGet<Channel>(db, 'channel');

function toVideo(it: any): Video {
  return {
    id: String(it.id), title: String(it.snippet?.title ?? ''), description: String(it.snippet?.description ?? ''),
    tags: Array.isArray(it.snippet?.tags) ? it.snippet.tags.map(String) : [], categoryId: String(it.snippet?.categoryId ?? ''),
    privacyStatus: String(it.status?.privacyStatus ?? ''), publishAt: it.status?.publishAt ? String(it.status.publishAt) : null,
    publishedAt: String(it.snippet?.publishedAt ?? ''), durationSec: isoDurationSec(it.contentDetails?.duration),
    views: n(it.statistics?.viewCount), likes: n(it.statistics?.likeCount), comments: n(it.statistics?.commentCount),
    thumb: String(it.snippet?.thumbnails?.medium?.url ?? it.snippet?.thumbnails?.default?.url ?? ''),
  };
}

/** 영상 id 들 → 상세(50개씩, 묶음마다 1) */
export async function fetchVideos(g: Google, ids: string[]): Promise<Video[]> {
  const out: Video[] = [];
  const clean = [...new Set(ids.filter(id => /^[\w-]{6,20}$/.test(id)))];
  for (let i = 0; i < clean.length; i += 50) {
    const j = await g.call(`${API}videos?part=snippet,status,statistics,contentDetails&id=${clean.slice(i, i + 50).join(',')}`, {}, 1);
    for (const it of j?.items ?? []) out.push(toVideo(it));
  }
  return out;
}

/** 최근 올린 영상(비공개 · 예약 포함) 최대 50개 → 캐시 */
export async function syncVideos(g: Google, db: DB, ch: Channel, now: number): Promise<Video[]> {
  if (!ch.uploads) return [];
  const j = await g.call(`${API}playlistItems?part=contentDetails&maxResults=50&playlistId=${encodeURIComponent(ch.uploads)}`, {}, 1);
  const ids = (j?.items ?? []).map((x: any) => String(x?.contentDetails?.videoId ?? ''));
  const vids = await fetchVideos(g, ids);
  vids.sort((a, b) => (b.publishedAt > a.publishedAt ? 1 : -1));
  kvSet(db, 'videos', { at: now, list: vids }, now);
  return vids;
}
export const cachedVideos = (db: DB) => kvGet<{ at: number; list: Video[] }>(db, 'videos');

/** 채널 전체의 새 댓글(최근 순, 100개씩 pages 쪽) → DB. 답글 초안 · 처리 표시는 그대로 둔다 */
export async function syncComments(g: Google, db: DB, ch: Channel, now: number, pages = 2): Promise<{ seen: number; added: number }> {
  const titles = new Map((cachedVideos(db)?.list ?? []).map(v => [v.id, v.title]));
  const up = db.prepare(`INSERT INTO comments(id, video_id, video_title, author, text, published_at, like_count, reply_count, owner_replied, done, synced_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET video_title=CASE WHEN excluded.video_title<>'' THEN excluded.video_title ELSE comments.video_title END,
      text=excluded.text, like_count=excluded.like_count, reply_count=excluded.reply_count,
      owner_replied=MAX(comments.owner_replied, excluded.owner_replied), done=MAX(comments.done, excluded.done), synced_at=excluded.synced_at`);
  const has = db.prepare('SELECT 1 FROM comments WHERE id=?');
  let token = '', seen = 0, added = 0;
  for (let p = 0; p < pages; p++) {
    const j = await g.call(`${API}commentThreads?part=snippet,replies&allThreadsRelatedToChannelId=${encodeURIComponent(ch.id)}&maxResults=100&order=time&textFormat=plainText${token ? '&pageToken=' + encodeURIComponent(token) : ''}`, {}, 1);
    for (const t of j?.items ?? []) {
      const top = t?.snippet?.topLevelComment;
      const s = top?.snippet;
      if (!top?.id || !s) continue;
      seen++;
      const authorCh = String(s.authorChannelId?.value ?? '');
      const own = authorCh === ch.id;
      const ownerReplied = (t.replies?.comments ?? []).some((r: any) => r?.snippet?.authorChannelId?.value === ch.id);
      const vid = String(t.snippet?.videoId ?? s.videoId ?? '');
      if (!has.get(top.id)) added++;
      up.run(String(top.id), vid, titles.get(vid) ?? '', String(s.authorDisplayName ?? '').slice(0, 100),
        String(s.textDisplay ?? s.textOriginal ?? '').slice(0, 5000), Date.parse(s.publishedAt) || 0,
        n(s.likeCount), n(t.snippet?.totalReplyCount), ownerReplied || own ? 1 : 0, own ? 1 : 0, now);
    }
    token = String(j?.nextPageToken ?? '');
    if (!token) break;
  }
  kvSet(db, 'comments_synced', now, now);
  return { seen, added };
}

/** 답글 달기(사용량 50). 글은 부르는 쪽에서 검사 · 확인을 마친 것만 */
export async function postReply(g: Google, parentId: string, text: string): Promise<string> {
  const j = await g.call(`${API}comments?part=snippet`, { method: 'POST', body: { snippet: { parentId, textOriginal: text } } }, 50);
  return String(j?.id ?? '');
}

export interface VideoPatch { title?: string; description?: string; tags?: string[]; publishAt?: string }

/** 영상 글 검사(유튜브 규칙: 제목 100자, 설명 5000바이트, 꺾쇠 금지, 태그 합 500자) */
export function checkPatch(p: VideoPatch, now: number): string[] {
  const errs: string[] = [];
  if (p.title !== undefined) {
    if (!p.title.trim()) errs.push('제목이 비었어요');
    if ([...p.title].length > 100) errs.push('제목은 100자까지예요');
    if (/[<>]/.test(p.title)) errs.push('제목에 < > 는 못 써요');
  }
  if (p.description !== undefined) {
    if (Buffer.byteLength(p.description, 'utf8') > 5000) errs.push('설명은 5000바이트(한글 약 1600자)까지예요');
    if (/[<>]/.test(p.description)) errs.push('설명에 < > 는 못 써요');
  }
  if (p.tags !== undefined) {
    const total = p.tags.reduce((s, t) => s + [...t].length + (/\s/.test(t) ? 2 : 0), 0) + Math.max(0, p.tags.length - 1);
    if (total > 500) errs.push('태그는 합쳐서 500자까지예요');
    if (p.tags.some(t => /[<>,]/.test(t))) errs.push('태그에 < > , 는 못 써요');
  }
  if (p.publishAt !== undefined) {
    const t = Date.parse(p.publishAt);
    if (!Number.isFinite(t)) errs.push('예약 시간 형식이 틀렸어요');
    else if (t < now + 15 * 60_000) errs.push('예약 시간은 지금부터 15분 뒤 이후로 해 주세요');
  }
  return errs;
}

/** 영상 글 고치기: 지금 값을 읽어 빠진 칸을 채운 뒤 보냄(읽기 1 + 고치기 50) */
export async function updateVideoText(g: Google, id: string, p: VideoPatch, now: number): Promise<Video> {
  const errs = checkPatch(p, now);
  if (errs.length) throw new HttpError(400, 'BAD_INPUT', errs.join(' · '));
  const j = await g.call(`${API}videos?part=snippet,status&id=${encodeURIComponent(id)}`, {}, 1);
  const it = j?.items?.[0];
  if (!it) throw new HttpError(404, 'GOOGLE_NOT_FOUND', '유튜브에서 이 영상을 찾지 못했어요');
  const s = it.snippet ?? {}, st = it.status ?? {};
  const snippet: Record<string, unknown> = {
    title: p.title ?? s.title, categoryId: s.categoryId, description: p.description ?? s.description ?? '',
    tags: p.tags ?? s.tags ?? [],
  };
  if (s.defaultLanguage) snippet.defaultLanguage = s.defaultLanguage;
  if (s.defaultAudioLanguage) snippet.defaultAudioLanguage = s.defaultAudioLanguage;
  const body: Record<string, unknown> = { id, snippet };
  const parts = ['snippet'];
  if (p.publishAt !== undefined) {
    if (st.privacyStatus !== 'private') throw new HttpError(400, 'NOT_PRIVATE', '예약 공개는 아직 공개한 적 없는 비공개 영상만 돼요');
    const status: Record<string, unknown> = {
      privacyStatus: 'private', publishAt: new Date(Date.parse(p.publishAt)).toISOString(),
      embeddable: st.embeddable ?? true, publicStatsViewable: st.publicStatsViewable ?? true, license: st.license ?? 'youtube',
    };
    if (typeof st.selfDeclaredMadeForKids === 'boolean') status.selfDeclaredMadeForKids = st.selfDeclaredMadeForKids;
    if (typeof st.containsSyntheticMedia === 'boolean') status.containsSyntheticMedia = st.containsSyntheticMedia;
    body.status = status;
    parts.push('status');
  }
  const out = await g.call(`${API}videos?part=${parts.join(',')}`, { method: 'PUT', body }, 50);
  return toVideo({ ...out, statistics: it.statistics, contentDetails: it.contentDetails });
}
