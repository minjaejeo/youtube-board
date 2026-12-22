// 올리기 비밀번호: 답글 올리기 · 영상 글 반영에만 쓰는 두 번째 비밀번호. 채널 주인이 보드 화면에서 직접 정한다.
// - .env 에는 없다. 로그인 비밀번호(.env)를 아는 사람이나 프로그램도 이것 없이는 유튜브에 올리지 못한다.
// - 파일(var/post-password.json)에는 scrypt 해시와 솔트만 둔다(되돌릴 수 없음, SC-AUTH-11).
// - 파일이 있는데 읽을 수 없거나 모양이 틀리면 '정해져 있음 + 확인 실패'로 본다(실패하면 거부, SC-BASE-01).
// - 잊으면: 보드를 끄고 이 파일을 지운 뒤 다시 켜서 새로 정한다.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export const POST_PW_MIN = 10;
export const POST_PW_MAX = 200;

export interface PostPw {
  /** 정해져 있는지(파일이 있으면 true — 모양이 틀려도 true 로 보고 확인은 실패시킨다) */
  isSet(): boolean;
  /** 새로 정하기 · 바꾸기(길이 검사는 부르는 쪽에서도 하지만 여기서도 막는다) */
  set(pw: string): Promise<void>;
  /** 맞는지 확인 */
  verify(pw: string): Promise<boolean>;
}

export function createPostPw(file: string): PostPw {
  function read(): { salt: Buffer; hash: Buffer } | null {
    try {
      const j = JSON.parse(readFileSync(file, 'utf8'));
      if (j?.v !== 1 || typeof j.salt !== 'string' || typeof j.hash !== 'string') return null;
      const salt = Buffer.from(j.salt, 'base64'), hash = Buffer.from(j.hash, 'base64');
      return salt.length === 16 && hash.length === 32 ? { salt, hash } : null;
    } catch { return null; /* 읽을 수 없음 → 확인 실패로 처리 */ }
  }
  return {
    isSet: () => existsSync(file),
    async set(pw) {
      if (typeof pw !== 'string' || pw.length < POST_PW_MIN || pw.length > POST_PW_MAX) throw new Error('올리기 비밀번호 길이가 맞지 않아요');
      const salt = randomBytes(16);
      const hash = await scrypt(pw, salt, 32);
      const tmp = file + '.tmp';
      writeFileSync(tmp, JSON.stringify({ v: 1, salt: salt.toString('base64'), hash: hash.toString('base64'), setAt: Date.now() }), { mode: 0o600 });
      renameSync(tmp, file);
    },
    async verify(pw) {
      if (typeof pw !== 'string' || pw.length < 1 || pw.length > POST_PW_MAX) return false;
      const s = read();
      if (!s) return false;
      return timingSafeEqual(await scrypt(pw, s.salt, 32), s.hash);
    },
  };
}
