// 데이터 저장(node:sqlite). SQL 은 모두 자리표시자(?)로만 값을 넣는다(SC-DB-01).
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export type DB = DatabaseSync;

export function openDb(dataDir: string | ':memory:'): DB {
  let db: DB;
  if (dataDir === ':memory:') db = new DatabaseSync(':memory:');
  else { mkdirSync(dataDir, { recursive: true }); db = new DatabaseSync(join(dataDir, 'youtube-board.db')); }
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, action TEXT NOT NULL, ok INTEGER NOT NULL, detail TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
    CREATE TABLE IF NOT EXISTS comments (
      id TEXT PRIMARY KEY, video_id TEXT NOT NULL, video_title TEXT NOT NULL DEFAULT '', author TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL DEFAULT '', published_at INTEGER NOT NULL DEFAULT 0, like_count INTEGER NOT NULL DEFAULT 0,
      reply_count INTEGER NOT NULL DEFAULT 0, owner_replied INTEGER NOT NULL DEFAULT 0,
      draft TEXT, draft_at INTEGER, posted_text TEXT, posted_at INTEGER, done INTEGER NOT NULL DEFAULT 0, synced_at INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS comments_published ON comments(published_at DESC);
    CREATE TABLE IF NOT EXISTS video_drafts (
      video_id TEXT PRIMARY KEY, notes TEXT NOT NULL DEFAULT '', sponsored INTEGER NOT NULL DEFAULT 0, ai TEXT,
      title TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '[]',
      publish_at INTEGER, applied_at INTEGER, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS quota (day TEXT PRIMARY KEY, units INTEGER NOT NULL);
  `);
  return db;
}

export function kvGet<T>(db: DB, key: string): T | null {
  const r = db.prepare('SELECT value FROM kv WHERE key=?').get(key) as { value: string } | undefined;
  if (!r) return null;
  try { return JSON.parse(r.value) as T; } catch { return null; }
}
export function kvSet(db: DB, key: string, value: unknown, now: number) {
  db.prepare('INSERT INTO kv(key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at')
    .run(key, JSON.stringify(value), now);
}
export function kvDel(db: DB, key: string) { db.prepare('DELETE FROM kv WHERE key=?').run(key); }

/** 감사 기록(바꾸거나 지울 수 없음). detail 에는 비밀값 · 토큰 · 댓글 원문을 넣지 않는다 */
export function audit(db: DB, action: string, ok: boolean, detail: Record<string, unknown>, now: number) {
  const d = JSON.stringify(detail).slice(0, 1000);
  db.prepare('INSERT INTO audit(at, action, ok, detail) VALUES (?, ?, ?, ?)').run(now, action.slice(0, 60), ok ? 1 : 0, d);
}
export function recentAudit(db: DB, limit = 30) {
  return db.prepare('SELECT at, action, ok, detail FROM audit ORDER BY id DESC LIMIT ?').all(Math.min(200, Math.max(1, limit))) as { at: number; action: string; ok: number; detail: string }[];
}

/** YouTube Data API 하루 사용량(태평양 시간 자정에 초기화되는 구글 기준과 같게 날짜를 셈) */
export function pacificDay(now: number) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
}
export function addQuota(db: DB, units: number, now: number) {
  db.prepare('INSERT INTO quota(day, units) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET units=units+excluded.units').run(pacificDay(now), units);
}
export function quotaToday(db: DB, now: number) {
  const r = db.prepare('SELECT units FROM quota WHERE day=?').get(pacificDay(now)) as { units: number } | undefined;
  return r?.units ?? 0;
}
