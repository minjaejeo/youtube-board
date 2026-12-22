// 작은 로거(SC-SAST-02). 비밀값 · 토큰 · 댓글 원문은 넘기지 않는다 — 부르는 쪽이 요약만 넘긴다.
type Level = 'info' | 'warn' | 'error';

let quiet = false;
/** 시험에서 출력 끄기 */
export function setQuiet(v: boolean) { quiet = v; }

function write(level: Level, msg: string, extra?: Record<string, unknown>) {
  if (quiet) return;
  const at = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 19).replace('T', ' ');
  const tail = extra ? ' ' + JSON.stringify(extra).slice(0, 500) : '';
  process.stderr.write(`[${at} KST] [${level}] ${String(msg).slice(0, 300)}${tail}\n`);
}

export const log = {
  info: (m: string, e?: Record<string, unknown>) => write('info', m, e),
  warn: (m: string, e?: Record<string, unknown>) => write('warn', m, e),
  error: (m: string, e?: Record<string, unknown>) => write('error', m, e),
};
