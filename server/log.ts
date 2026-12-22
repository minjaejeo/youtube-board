// 작은 로거(SC-SAST-02). 비밀값 · 토큰 · 댓글 원문은 넘기지 않는다 — 부르는 쪽이 요약만 넘긴다.
// 화면(검은 창)에 쓰고, setLogFile 로 정한 파일(var/board.log)에도 남긴다. 2MB 가 넘으면 board.log.1 로 넘기고 새로 쓴다.
import { appendFileSync, renameSync, statSync } from 'node:fs';

type Level = 'info' | 'warn' | 'error';

const MAX_BYTES = 2 * 1024 * 1024;
let quiet = false;
let file: string | null = null;
/** 시험에서 출력 끄기 */
export function setQuiet(v: boolean) { quiet = v; }
/** 기록 파일 정하기(null = 파일에 안 씀) */
export function setLogFile(p: string | null) { file = p; }

function toFile(line: string) {
  if (!file) return;
  try {
    try { if (statSync(file).size > MAX_BYTES) renameSync(file, file + '.1'); } catch { /* 아직 파일이 없음 */ }
    appendFileSync(file, line, { encoding: 'utf8', mode: 0o600 });
  } catch { /* 파일 기록 실패는 무시(화면 출력은 남음) */ }
}

function write(level: Level, msg: string, extra?: Record<string, unknown>) {
  if (quiet) return;
  const at = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 19).replace('T', ' ');
  const tail = extra ? ' ' + JSON.stringify(extra).slice(0, 500) : '';
  const line = `[${at} KST] [${level}] ${String(msg).slice(0, 300)}${tail}\n`;
  process.stderr.write(line);
  toFile(line);
}

export const log = {
  info: (m: string, e?: Record<string, unknown>) => write('info', m, e),
  warn: (m: string, e?: Record<string, unknown>) => write('warn', m, e),
  error: (m: string, e?: Record<string, unknown>) => write('error', m, e),
};
