// YouTube Analytics API(읽기 전용): 조회수 · 시청 시간 · 구독자 · 인기 영상 · 쇼츠/일반 · 유입 경로 · 시청자 · 국가 · 수익 조건 진행(추정).
// 항목마다 따로 불러서 하나가 실패해도 나머지는 보인다. 최근 2~3일은 유튜브 집계가 늦어 비어 있을 수 있다.
import type { Google } from './google.ts';
import type { DB } from './store.ts';
import { kvGet, kvSet } from './store.ts';
import { cachedChannel, cachedVideos, fetchVideos } from './youtube.ts';
import { HttpError } from './app.ts';

const REPORTS = 'https://youtubeanalytics.googleapis.com/v2/reports';
export const RANGES = [7, 28, 90, 365] as const;

type Row = Record<string, string | number>;

export interface Dashboard {
  days: number; start: string; end: string; fetchedAt: number;
  totals: { views: number; minutes: number; avgViewSec: number; avgViewPct: number; subsGained: number; subsLost: number; likes: number; comments: number; shares: number } | null;
  prev: { views: number; minutes: number; subsNet: number } | null;
  daily: { day: string; views: number; minutes: number; subsNet: number }[];
  top: { id: string; title: string; thumb: string; views: number; minutes: number; avgViewSec: number; avgViewPct: number }[];
  contentType: { type: string; views: number; minutes: number }[];
  traffic: { source: string; views: number; minutes: number }[];
  audience: { age: string; gender: string; pct: number }[];
  countries: { country: string; views: number }[];
  ypp: { subs: number | null; longHours12m: number | null; shortsViews90d: number | null } | null;
  errors: Record<string, string>;
}

/** 한국 날짜(YYYY-MM-DD) */
export function kstDate(ms: number) { return new Date(ms + 9 * 3600e3).toISOString().slice(0, 10); }
const DAY = 86400e3;

export function rowsOf(j: any): Row[] {
  const cols: string[] = (j?.columnHeaders ?? []).map((c: any) => String(c?.name ?? ''));
  return (j?.rows ?? []).map((r: unknown[]) => Object.fromEntries(cols.map((c, i) => [c, r[i] as string | number])));
}
const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);

async function report(g: Google, p: Record<string, string>): Promise<Row[]> {
  const q = new URLSearchParams({ ids: 'channel==MINE', ...p });
  return rowsOf(await g.call(`${REPORTS}?${q}`));
}

/** 콘텐츠 종류 이름을 한 모양으로: 유튜브는 'shorts' · 'videoOnDemand' · 'liveStream' 처럼 보낸다 → 'SHORTS' · 'VIDEO_ON_DEMAND' · 'LIVE_STREAM' */
export function contentTypeKey(v: unknown): string {
  return String(v ?? '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
}

export async function buildDashboard(g: Google, db: DB, days: number, now: number): Promise<Dashboard> {
  if (!RANGES.includes(days as (typeof RANGES)[number])) throw new HttpError(400, 'BAD_RANGE', '기간은 7 · 28 · 90 · 365일 중에서');
  const end = kstDate(now), start = kstDate(now - (days - 1) * DAY);
  const pEnd = kstDate(now - days * DAY), pStart = kstDate(now - (2 * days - 1) * DAY);
  const d: Dashboard = { days, start, end, fetchedAt: now, totals: null, prev: null, daily: [], top: [], contentType: [], traffic: [], audience: [], countries: [], ypp: null, errors: {} };
  const range = { startDate: start, endDate: end };

  const part = async (name: string, f: () => Promise<void>) => {
    try { await f(); } catch (e) {
      // 한 항목 실패는 그 칸에만 표시(인증 · 사용량 문제는 전체 실패로 올림)
      if (e instanceof HttpError && (e.code === 'GOOGLE_AUTH' || e.code === 'NOT_CONNECTED' || e.code === 'NOT_CONFIGURED')) throw e;
      d.errors[name] = e instanceof HttpError ? e.message : '불러오지 못했어요';
    }
  };

  await part('totals', async () => {
    const r = (await report(g, { ...range, metrics: 'views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,subscribersGained,subscribersLost,likes,comments,shares' }))[0] ?? {};
    d.totals = { views: num(r.views), minutes: num(r.estimatedMinutesWatched), avgViewSec: num(r.averageViewDuration), avgViewPct: num(r.averageViewPercentage),
      subsGained: num(r.subscribersGained), subsLost: num(r.subscribersLost), likes: num(r.likes), comments: num(r.comments), shares: num(r.shares) };
  });
  await part('prev', async () => {
    const r = (await report(g, { startDate: pStart, endDate: pEnd, metrics: 'views,estimatedMinutesWatched,subscribersGained,subscribersLost' }))[0] ?? {};
    d.prev = { views: num(r.views), minutes: num(r.estimatedMinutesWatched), subsNet: num(r.subscribersGained) - num(r.subscribersLost) };
  });
  await part('daily', async () => {
    const rows = await report(g, { ...range, dimensions: days > 90 ? 'month' : 'day', metrics: 'views,estimatedMinutesWatched,subscribersGained,subscribersLost', sort: days > 90 ? 'month' : 'day' });
    d.daily = rows.map(r => ({ day: String(r.day ?? r.month), views: num(r.views), minutes: num(r.estimatedMinutesWatched), subsNet: num(r.subscribersGained) - num(r.subscribersLost) }));
  });
  await part('top', async () => {
    const rows = await report(g, { ...range, dimensions: 'video', metrics: 'views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage', sort: '-views', maxResults: '10' });
    const known = new Map((cachedVideos(db)?.list ?? []).map(v => [v.id, v]));
    const miss = rows.map(r => String(r.video)).filter(id => !known.has(id));
    if (miss.length) for (const v of await fetchVideos(g, miss)) known.set(v.id, v);
    d.top = rows.map(r => {
      const v = known.get(String(r.video));
      return { id: String(r.video), title: v?.title ?? '(제목 모름)', thumb: v?.thumb ?? '', views: num(r.views), minutes: num(r.estimatedMinutesWatched), avgViewSec: num(r.averageViewDuration), avgViewPct: num(r.averageViewPercentage) };
    });
  });
  await part('contentType', async () => {
    const rows = await report(g, { ...range, dimensions: 'creatorContentType', metrics: 'views,estimatedMinutesWatched' });
    d.contentType = rows.map(r => ({ type: contentTypeKey(r.creatorContentType), views: num(r.views), minutes: num(r.estimatedMinutesWatched) })).sort((a, b) => b.views - a.views);
  });
  await part('traffic', async () => {
    const rows = await report(g, { ...range, dimensions: 'insightTrafficSourceType', metrics: 'views,estimatedMinutesWatched', sort: '-views' });
    d.traffic = rows.map(r => ({ source: String(r.insightTrafficSourceType), views: num(r.views), minutes: num(r.estimatedMinutesWatched) }));
  });
  await part('audience', async () => {
    const rows = await report(g, { ...range, dimensions: 'ageGroup,gender', metrics: 'viewerPercentage' });
    d.audience = rows.map(r => ({ age: String(r.ageGroup), gender: String(r.gender), pct: num(r.viewerPercentage) }));
  });
  await part('countries', async () => {
    const rows = await report(g, { ...range, dimensions: 'country', metrics: 'views', sort: '-views', maxResults: '8' });
    d.countries = rows.map(r => ({ country: String(r.country), views: num(r.views) }));
  });
  await part('ypp', async () => {
    // 수익 조건(추정): 구독자 1,000 + (최근 12개월 일반 영상 공개 시청 4,000시간 또는 최근 90일 쇼츠 조회 1,000만)
    const y = await report(g, { startDate: kstDate(now - 364 * DAY), endDate: end, dimensions: 'creatorContentType', metrics: 'estimatedMinutesWatched' });
    const s = await report(g, { startDate: kstDate(now - 89 * DAY), endDate: end, dimensions: 'creatorContentType', metrics: 'views' });
    const longMin = y.filter(r => ['VIDEO_ON_DEMAND', 'LIVE_STREAM'].includes(contentTypeKey(r.creatorContentType))).reduce((a, r) => a + num(r.estimatedMinutesWatched), 0);
    const shorts = s.filter(r => contentTypeKey(r.creatorContentType) === 'SHORTS').reduce((a, r) => a + num(r.views), 0);
    d.ypp = { subs: cachedChannel(db)?.subscribers ?? null, longHours12m: Math.round(longMin / 6) / 10, shortsViews90d: shorts };
  });

  kvSet(db, `dash:${days}`, d, now);
  return d;
}

export const cachedDashboard = (db: DB, days: number) => kvGet<Dashboard>(db, `dash:${days}`);
