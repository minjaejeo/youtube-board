// 외부 호출(구글만). 전체 시간 상한 · 응답 크기 상한 · 리다이렉트 거부(SC-NET-07).
// 접속 주소는 코드에 고정된 구글 주소뿐이라 사용자 입력 주소로 접속하는 일은 없다(SSRF 해당 없음).

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export interface NetResult { status: number; headers: Headers; text: string }

export class NetError extends Error {
  readonly kind: 'timeout' | 'too_large' | 'redirect' | 'network';
  constructor(kind: NetError['kind'], message: string) { super(message); this.name = 'NetError'; this.kind = kind; }
}

const ALLOWED_HOSTS = new Set(['oauth2.googleapis.com', 'www.googleapis.com', 'youtube.googleapis.com', 'youtubeanalytics.googleapis.com', 'accounts.google.com']);

/** 구글 주소만 허용(실수로 다른 곳에 토큰을 보내지 않게) */
export function assertGoogleUrl(url: string) {
  let u: URL;
  try { u = new URL(url); } catch { throw new NetError('network', '주소 형식 오류'); }
  if (u.protocol !== 'https:' || !ALLOWED_HOSTS.has(u.hostname)) throw new NetError('network', '허용하지 않은 주소');
}

export async function request(fetchFn: FetchFn, url: string, init: RequestInit, opt: { timeoutMs?: number; maxBytes?: number } = {}): Promise<NetResult> {
  assertGoogleUrl(url);
  const timeoutMs = opt.timeoutMs ?? 25_000, maxBytes = opt.maxBytes ?? 4_000_000;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    let res: Response;
    try {
      res = await fetchFn(url, { ...init, redirect: 'manual', signal: ctl.signal });
    } catch (e) {
      if (ctl.signal.aborted) throw new NetError('timeout', `구글 응답이 ${Math.round(timeoutMs / 1000)}초 안에 오지 않았어요`);
      throw new NetError('network', '구글에 연결하지 못했어요(인터넷 연결 확인)');
    }
    if (res.status >= 300 && res.status < 400) throw new NetError('redirect', '구글이 다른 주소로 보내려 해서 멈췄어요');
    const len = Number(res.headers.get('content-length') ?? 0);
    if (len > maxBytes) throw new NetError('too_large', '구글 응답이 너무 커요');
    const body = res.body;
    if (!body) return { status: res.status, headers: res.headers, text: '' };
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (let done = false; !done;) {
      let r: ReadableStreamReadResult<Uint8Array>;
      try { r = await reader.read(); } catch {
        if (ctl.signal.aborted) throw new NetError('timeout', `구글 응답이 ${Math.round(timeoutMs / 1000)}초 안에 끝나지 않았어요`);
        throw new NetError('network', '구글 응답을 읽다가 끊겼어요');
      }
      done = r.done;
      if (r.value) {
        total += r.value.byteLength;
        if (total > maxBytes) { await reader.cancel().catch(() => undefined); throw new NetError('too_large', '구글 응답이 너무 커요'); }
        chunks.push(r.value);
      }
    }
    return { status: res.status, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') };
  } finally {
    clearTimeout(timer);
  }
}
