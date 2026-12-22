// 구글 연결 토큰을 DB 에 암호화해서 둔다(AES-256-GCM). 열쇠는 데이터 폴더의 secret.key(소유자 전용, 처음 켤 때 무작위로 만듦).
// 복호화에 실패하면 평문으로 대신 쓰지 않고 오류로 끝낸다(SC-SECRET-04). 열쇠 파일을 지우면 다시 연결해야 한다.
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export class SecretBoxError extends Error {
  constructor(message: string) { super(message); this.name = 'SecretBoxError'; }
}

export interface SecretBox { seal(plain: string): string; open(sealed: string): string }

export function loadKey(dataDir: string): Buffer {
  const p = join(dataDir, 'secret.key');
  if (existsSync(p)) {
    const k = Buffer.from(readFileSync(p, 'utf8').trim(), 'base64');
    if (k.length !== 32) throw new SecretBoxError('secret.key 가 손상됐어요(32바이트가 아님)');
    return k;
  }
  mkdirSync(dataDir, { recursive: true });
  const k = randomBytes(32);
  // 새 파일을 소유자 전용으로 만든 뒤 바꿔 끼움(SC-SECRET-06)
  writeFileSync(p + '.tmp', k.toString('base64'), { mode: 0o600, flag: 'wx' });
  renameSync(p + '.tmp', p);
  return k;
}

export function secretBox(key: Buffer): SecretBox {
  if (key.length !== 32) throw new SecretBoxError('열쇠 길이 오류');
  return {
    seal(plain) {
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', key, iv);
      const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
      return 'v1.' + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
    },
    open(sealed) {
      if (typeof sealed !== 'string' || !sealed.startsWith('v1.')) throw new SecretBoxError('저장된 토큰 형식 오류');
      const b = Buffer.from(sealed.slice(3), 'base64');
      if (b.length < 29) throw new SecretBoxError('저장된 토큰 형식 오류');
      try {
        const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
        d.setAuthTag(b.subarray(12, 28));
        return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
      } catch {
        throw new SecretBoxError('저장된 토큰을 풀지 못했어요(열쇠 파일이 바뀌었으면 다시 연결해 주세요)');
      }
    },
  };
}
