// 유튜브 보드 서버. 실행: node --env-file=.env server/main.ts (또는 start-board.cmd)
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, isLoopbackHost } from './config.ts';
import { openDb } from './store.ts';
import { loadKey, secretBox } from './secretbox.ts';
import { createAuth } from './auth.ts';
import { createPostPw } from './postpw.ts';
import { createGoogle } from './google.ts';
import { claudeRunner } from './ai.ts';
import { createApp } from './app.ts';
import { featureRoutes, startAutoSync } from './routes.ts';
import { log, setLogFile } from './log.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let cfg: ReturnType<typeof loadConfig>;
try { cfg = loadConfig(process.env, root); } catch (e) {
  // 설정 오류는 다시 켜도 같으므로 78 로 끝냄(start-board.cmd 가 되풀이하지 않고 멈춤)
  log.error(`설정 오류: ${(e as Error).message}`);
  process.exit(78);
}
const db = openDb(cfg.dataDir);
setLogFile(join(cfg.dataDir, 'board.log'));
const box = secretBox(loadKey(cfg.dataDir));
const auth = await createAuth(cfg.password);
const google = createGoogle({ client: cfg.google, redirectUri: cfg.redirectUri, fetchFn: fetch, db, box });
const ai = cfg.ai.enabled ? claudeRunner({ bin: cfg.ai.bin, model: cfg.ai.model, cwd: join(cfg.dataDir, 'ai-empty'), timeoutMs: cfg.ai.timeoutMs }) : null;
const postPw = createPostPw(join(cfg.dataDir, 'post-password.json')); // 올리기 비밀번호(화면에서 정함, 해시만)
const deps = { auth, google, db, ai, now: Date.now, redirectUri: cfg.redirectUri, syncHours: cfg.syncHours, postPw };
const routes = featureRoutes(deps);
const handle = createApp({ auth, allowedOrigins: cfg.allowedOrigins, publicDir: join(root, 'public'), routes });

const server = createServer((req, res) => { void handle(req, res); });
server.headersTimeout = 30_000;
server.requestTimeout = Math.max(180_000, cfg.ai.timeoutMs * 2 + 30_000); // AI 초안(다시 쓰기 1번 포함)을 기다릴 수 있게
server.listen(cfg.port, cfg.host, () => {
  log.info(`유튜브 보드 켜짐: http://${cfg.host === '0.0.0.0' ? 'localhost' : cfg.host}:${cfg.port}`, {
    google: cfg.google ? '열쇠 있음' : '열쇠 없음', connected: google.connected(), ai: cfg.ai.enabled, syncHours: cfg.syncHours, postPassword: postPw.isSet() ? '정해짐' : '아직 없음',
  });
  if (!isLoopbackHost(cfg.host)) log.warn('이 PC 밖에서도 열리는 주소로 켰어요. Tailscale 같은 사설망 안에서만 쓰세요');
});
const stopSync = startAutoSync({ ...deps, routes });

function shutdown() {
  stopSync();
  server.close(() => { db.close(); process.exit(0); });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
