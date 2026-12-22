// 유튜브 보드 화면. 바깥 데이터(제목 · 댓글 · 이름)는 모두 textContent 로만 넣는다.
import { h, fmt, areaChart, hBars, segBar, meter, statTile, tableView, hideTip } from '/charts.js';

const $ = (id) => document.getElementById(id);
let csrf = '';
let status = null;
let days = 28;
let commentView = 'open';
let selectedVideo = null;

// ── 공통 ──
const when = (ms) => (ms ? new Date(ms).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
const whenIso = (s) => (s ? when(Date.parse(s)) : '—');

function flash(text, kind = 'ok') {
  const n = h('div', { class: `notice ${kind}`, text });
  $('flash').replaceChildren(n);
  if (kind === 'ok') setTimeout(() => n.remove(), 6000);
}

async function api(method, path, body, retried = false) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (method !== 'GET') headers['x-csrf-token'] = csrf;
  const res = await fetch(path, { method, credentials: 'same-origin', headers, body: body ? JSON.stringify(body) : undefined });
  let j = {};
  try { j = await res.json(); } catch { j = {}; }
  if (res.status === 401 && j.error === 'LOGIN_REQUIRED') { showLogin(); throw new Error('로그인이 필요해요'); }
  if (res.status === 403 && (j.error === 'STEP_UP_REQUIRED' || j.error === 'POST_UNLOCK_REQUIRED') && !retried) {
    if (await askSecret(j.error === 'POST_UNLOCK_REQUIRED' ? 'post' : 'login')) return api(method, path, body, true);
    throw new Error('취소했어요');
  }
  if (!res.ok) throw new Error(j.message || `오류 ${res.status}`);
  return j;
}

const SECRET = {
  login: { title: '비밀번호 한 번 더', why: '중요한 일이라 로그인 비밀번호를 확인할게요(30분 동안 다시 묻지 않아요).', path: '/api/step-up' },
  post: { title: '올리기 비밀번호', why: '유튜브에 올리는 일이라 올리기 비밀번호를 확인할게요(로그인 비밀번호와 따로 · 30분 동안 다시 묻지 않아요).', path: '/api/post-unlock' },
};
/** 비밀번호 확인 창(kind: login = 로그인 비밀번호 재확인, post = 올리기 비밀번호) */
function askSecret(kind) {
  const k = SECRET[kind];
  return new Promise((resolve) => {
    const dlg = $('stepUp'), pw = $('stepUpPw'), msg = $('stepUpMsg');
    pw.value = ''; msg.textContent = '';
    $('stepUpTitle').textContent = k.title; $('stepUpWhy').textContent = k.why;
    const done = (v) => { cleanup(); dlg.close(); resolve(v); };
    const onSubmit = async (ev) => {
      ev.preventDefault();
      try {
        await api('POST', k.path, { password: pw.value }, true);
        done(true);
      } catch (e) { msg.textContent = e.message; }
    };
    const onCancel = () => done(false);
    const cleanup = () => { $('stepUpForm').removeEventListener('submit', onSubmit); $('stepUpCancel').removeEventListener('click', onCancel); dlg.removeEventListener('cancel', onCancel); };
    $('stepUpForm').addEventListener('submit', onSubmit);
    $('stepUpCancel').addEventListener('click', onCancel);
    dlg.addEventListener('cancel', onCancel);
    dlg.showModal();
    pw.focus();
  });
}

function busy(btn, f) {
  return async (...a) => {
    if (btn.disabled) return;
    const t = btn.textContent;
    btn.disabled = true; btn.textContent = '…' + t;
    try { await f(...a); } catch (e) { flash(e.message, 'err'); } finally { btn.disabled = false; btn.textContent = t; }
  };
}
function button(text, f, cls = '') {
  const b = h('button', { type: 'button', class: cls, text });
  b.addEventListener('click', busy(b, f));
  return b;
}

// ── 로그인 ──
function showLogin() {
  $('app').classList.add('hidden');
  $('login').classList.remove('hidden');
  $('pw').focus();
}
$('loginForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  $('loginMsg').textContent = '';
  try {
    await api('POST', '/api/login', { password: $('pw').value });
    $('pw').value = '';
    await start();
  } catch (e) { $('loginMsg').textContent = e.message; }
});
$('logout').addEventListener('click', async () => {
  try { await api('POST', '/api/logout'); } catch { /* 이미 나간 상태 */ }
  csrf = ''; showLogin();
});

async function start() {
  const me = await api('GET', '/api/me');
  if (!me.loggedIn) { showLogin(); return; }
  csrf = me.csrf;
  $('login').classList.add('hidden');
  $('app').classList.remove('hidden');
  await loadStatus();
  const q = new URLSearchParams(location.search);
  const c = q.get('connect');
  if (c) {
    const msg = { ok: '구글 연결이 끝났어요. 채널 · 영상 · 댓글 · 통계를 읽었어요', login: '로그인이 풀려서 연결을 마치지 못했어요. 다시 해 주세요',
      GOOGLE_DENIED: '구글 화면에서 연결을 취소했어요', GOOGLE_SCOPE: '구글 화면에서 모든 항목에 체크해야 해요. 다시 연결해 주세요',
      BAD_STATE: '연결 요청이 만료됐어요. 처음부터 다시 해 주세요' }[c] ?? `연결하지 못했어요(${c})`;
    flash(msg, c === 'ok' ? 'ok' : 'err');
    history.replaceState(null, '', location.pathname + location.hash);
  }
  route();
}

async function loadStatus() {
  status = await api('GET', '/api/status');
  const ch = status.channel;
  $('chName').textContent = ch ? ch.title : '';
  try {
    const c = await api('GET', '/api/comments?view=open');
    $('openCount').textContent = c.open ? `(${c.open})` : '';
  } catch { $('openCount').textContent = ''; }
}

// ── 탭 ──
function route() {
  const tab = (location.hash || '#dash').slice(1).split('?')[0];
  const t = ['dash', 'comments', 'videos', 'settings'].includes(tab) ? tab : 'dash';
  for (const a of document.querySelectorAll('nav a')) a.classList.toggle('on', a.dataset.tab === t);
  for (const el of document.querySelectorAll('.tab')) el.classList.toggle('hidden', el.id !== `tab-${t}`);
  hideTip();
  $('flash').replaceChildren();
  ({ dash: renderDash, comments: renderComments, videos: renderVideos, settings: renderSettings })[t]().catch(e => flash(e.message, 'err'));
}
window.addEventListener('hashchange', () => { if (!$('app').classList.contains('hidden')) route(); });

function needConnect(root) {
  if (status.google.connected) return false;
  root.replaceChildren(h('div', { class: 'notice' }, '아직 구글 연결 전이에요. ', h('a', { href: '#settings', text: '⚙️ 연결' }), '에서 먼저 연결해 주세요.'));
  return true;
}

// ── 📊 대시보드 ──
const TYPE = { VIDEO_ON_DEMAND: ['일반 영상', 'var(--series-1)'], SHORTS: ['쇼츠', 'var(--series-2)'], LIVE_STREAM: ['라이브', 'var(--series-3)'] };
const TRAFFIC = {
  YT_SEARCH: '유튜브 검색', SUBSCRIBER: '구독 · 홈 피드', RELATED_VIDEO: '추천 영상', EXT_URL: '바깥 사이트 · 앱', NO_LINK_OTHER: '직접 · 알 수 없음',
  PLAYLIST: '재생목록', SHORTS: '쇼츠 피드', NOTIFICATION: '알림', END_SCREEN: '최종 화면', YT_CHANNEL: '내 채널 화면', ADVERTISING: '광고',
  PROMOTED: '프로모션', YT_OTHER_PAGE: '유튜브 다른 화면', ANNOTATION: '카드 · 주석', CAMPAIGN_CARD: '캠페인 카드', HASHTAGS: '해시태그',
  SOUND_PAGE: '사운드 화면', VIDEO_REMIXES: '리믹스', NO_LINK_EMBEDDED: '퍼간 영상', YT_PLAYLIST_PAGE: '재생목록 화면', LIVE_REDIRECT: '라이브 연결', PRODUCT_PAGE: '상품 화면',
};
const AGE = { 'age13-17': '13~17세', 'age18-24': '18~24세', 'age25-34': '25~34세', 'age35-44': '35~44세', 'age45-54': '45~54세', 'age55-64': '55~64세', 'age65-': '65세 이상' };
const GENDER = { female: ['여성', 'var(--series-1)'], male: ['남성', 'var(--series-2)'], user_specified: ['직접 입력', 'var(--other)'] };
const regionName = (() => { try { const dn = new Intl.DisplayNames(['ko'], { type: 'region' }); return (c) => { try { return dn.of(c) ?? c; } catch { return c; } }; } catch { return (c) => c; } })();

function card(title, sub, ...kids) {
  return h('div', { class: 'card' }, h('h2', { text: title }), sub ? h('p', { class: 'sub', text: sub }) : null, ...kids);
}
function sectionError(d, name) {
  return d.errors?.[name] ? h('p', { class: 'muted', text: `불러오지 못했어요: ${d.errors[name]}` }) : null;
}

let dashData = null;
async function renderDash(force = false) {
  const root = $('tab-dash');
  if (needConnect(root)) return;
  const filters = h('div', { class: 'filters' },
    [7, 28, 90, 365].map(n => h('button', { type: 'button', class: `chip${n === days ? ' on' : ''}`, text: n === 365 ? '최근 1년' : `최근 ${n}일`, onclick: () => { days = n; renderDash(); } })),
    button('새로 읽기', () => renderDash(true)),
    h('span', { class: 'muted', id: 'dashAt' }));
  if (!$('dashBody')) root.replaceChildren(filters, h('div', { id: 'dashBody' }));
  else root.replaceChild(filters, root.firstChild);
  const body = $('dashBody');
  body.classList.add('stale');
  try {
    const r = await api('GET', `/api/dashboard?days=${days}${force ? '&force=1' : ''}`);
    dashData = r.dashboard;
  } finally { body.classList.remove('stale'); }
  const d = dashData;
  if (!d) { body.replaceChildren(h('div', { class: 'notice', text: '아직 통계를 읽지 못했어요. 새로 읽기를 눌러 주세요' })); return; }
  $('dashAt').textContent = `${d.start} ~ ${d.end} · ${when(d.fetchedAt)} 읽음 · 최근 2~3일은 유튜브 집계가 늦어 적게 보일 수 있어요`;
  const prevName = days === 365 ? '그 전 1년' : `그 전 ${days}일`;
  const t = d.totals;
  const kids = [];
  kids.push(t ? h('div', { class: 'tiles' },
    statTile({ label: '조회수', value: t.views, valueText: fmt.n(t.views), prev: d.prev?.views, prevName }),
    statTile({ label: '시청 시간', value: t.minutes, valueText: fmt.hours(t.minutes), prev: d.prev?.minutes, prevName }),
    statTile({ label: '구독자 순증', value: t.subsGained - t.subsLost, valueText: `${t.subsGained - t.subsLost >= 0 ? '+' : ''}${fmt.n(t.subsGained - t.subsLost)}명`, prev: d.prev?.subsNet, prevName }),
    statTile({ label: '평균 시청 시간', value: t.avgViewSec, valueText: fmt.dur(t.avgViewSec), prev: null }),
  ) : card('요약', null, sectionError(d, 'totals')));
  if (t) kids.push(h('p', { class: 'muted', text: `좋아요 ${fmt.n(t.likes)} · 댓글 ${fmt.n(t.comments)} · 공유 ${fmt.n(t.shares)} · 평균 시청률 ${fmt.pct(t.avgViewPct, 1)} · 구독 +${fmt.n(t.subsGained)} / −${fmt.n(t.subsLost)}` }));

  const dailyHost = h('div');
  const isMonth = days > 90;
  kids.push(card(isMonth ? '달별 조회수' : '날짜별 조회수', '선 위를 누르거나 손가락을 대면 그날 숫자가 보여요', dailyHost, sectionError(d, 'daily'),
    tableView([isMonth ? '달' : '날짜', '조회수', '시청 시간', '구독자 순증'], d.daily.map(r => [r.day, fmt.n(r.views), fmt.hours(r.minutes), fmt.n(r.subsNet)]))));

  const topHost = h('div'), typeHost = h('div');
  kids.push(h('div', { class: 'grid2' },
    card('인기 영상 TOP 10', '조회수 순', topHost, sectionError(d, 'top'),
      tableView(['영상', '조회수', '시청 시간', '평균 시청'], d.top.map(v => [v.title, fmt.n(v.views), fmt.hours(v.minutes), `${fmt.dur(v.avgViewSec)} (${fmt.pct(v.avgViewPct)})`]))),
    card('쇼츠 · 일반 영상', '조회수 나눔', typeHost, sectionError(d, 'contentType'),
      tableView(['종류', '조회수', '시청 시간'], d.contentType.map(c => [TYPE[c.type]?.[0] ?? '기타', fmt.n(c.views), fmt.hours(c.minutes)])))));

  const trafHost = h('div'), ageHost = h('div'), genHost = h('div');
  const ages = new Map(), gens = new Map();
  for (const a of d.audience) { ages.set(a.age, (ages.get(a.age) ?? 0) + a.pct); gens.set(a.gender, (gens.get(a.gender) ?? 0) + a.pct); }
  kids.push(h('div', { class: 'grid2' },
    card('어디서 보고 들어왔나', '유입 경로 · 조회수 순', trafHost, sectionError(d, 'traffic'),
      tableView(['경로', '조회수', '시청 시간'], d.traffic.map(r => [TRAFFIC[r.source] ?? r.source, fmt.n(r.views), fmt.hours(r.minutes)]))),
    card('누가 보나', '로그인한 시청자 기준 비율', ageHost, h('div', { style: 'height:10px' }), genHost, sectionError(d, 'audience'),
      tableView(['나이', '비율'], [...ages].map(([k, v]) => [AGE[k] ?? k, fmt.pct(v, 1)])))));

  const ctyHost = h('div'), yppHost = h('div');
  kids.push(h('div', { class: 'grid2' },
    card('나라', '조회수 상위', ctyHost, sectionError(d, 'countries'),
      tableView(['나라', '조회수'], d.countries.map(c => [regionName(c.country), fmt.n(c.views)]))),
    card('수익 창출 조건까지 (추정)', '구독자 1,000명 + (일반 영상 시청 4,000시간 또는 쇼츠 조회 1,000만) — 정확한 값은 유튜브 스튜디오 수익 창출 화면', yppHost, sectionError(d, 'ypp'))));
  body.replaceChildren(...kids);

  const drawDaily = () => areaChart(dailyHost, d.daily.map(r => ({ x: r.day, y: r.views, tip: [['조회수', fmt.n(r.views)], ['시청 시간', fmt.hours(r.minutes)], ['구독자 순증', `${r.subsNet >= 0 ? '+' : ''}${fmt.n(r.subsNet)}`]] })),
    { fmtX: fmt.day, fmtTitle: (x) => x, yName: '조회수', label: '날짜별 조회수 그래프' });
  drawDaily();
  let rt = 0;
  new ResizeObserver(() => { clearTimeout(rt); rt = setTimeout(drawDaily, 150); }).observe(dailyHost);
  hBars(topHost, d.top.map(v => ({ label: v.title, value: v.views, tip: [['조회수', fmt.n(v.views)], ['시청 시간', fmt.hours(v.minutes)], ['평균 시청', `${fmt.dur(v.avgViewSec)} (${fmt.pct(v.avgViewPct)})`]] })));
  const other = d.contentType.filter(c => !TYPE[c.type]).reduce((a, c) => a + c.views, 0);
  segBar(typeHost, [...d.contentType.filter(c => TYPE[c.type]).map(c => ({ label: TYPE[c.type][0], value: c.views, color: TYPE[c.type][1] })), { label: '기타', value: other, color: 'var(--other)' }], { name: '조회수' });
  hBars(trafHost, d.traffic.slice(0, 8).map(r => ({ label: TRAFFIC[r.source] ?? r.source, value: r.views, tip: [['조회수', fmt.n(r.views)], ['시청 시간', fmt.hours(r.minutes)]] })));
  hBars(ageHost, Object.keys(AGE).filter(k => ages.has(k)).map(k => ({ label: AGE[k], value: ages.get(k), valueText: fmt.pct(ages.get(k), 1) })), { name: '비율', empty: '시청자가 적으면 유튜브가 나이 · 성별을 보여 주지 않아요' });
  segBar(genHost, Object.keys(GENDER).map(k => ({ label: GENDER[k][0], value: Math.round((gens.get(k) ?? 0) * 10) / 10, color: GENDER[k][1] })), { name: '비율' });
  hBars(ctyHost, d.countries.map(c => ({ label: regionName(c.country), value: c.views })));
  if (d.ypp) {
    const y = d.ypp;
    meter(yppHost, { label: '구독자', value: y.subs ?? 0, goal: 1000, valueText: y.subs === null ? '비공개' : `${fmt.n(y.subs)}명`, goalText: '1,000명' });
    meter(yppHost, { label: '일반 영상 시청 시간 (최근 12개월)', value: y.longHours12m ?? 0, goal: 4000, valueText: `${fmt.n(y.longHours12m)}시간`, goalText: '4,000시간', note: '쇼츠 시청 시간은 들어가지 않아요' });
    meter(yppHost, { label: '쇼츠 조회수 (최근 90일)', value: y.shortsViews90d ?? 0, goal: 10_000_000, valueText: fmt.compact(y.shortsViews90d), goalText: '1,000만', note: '시청 시간 대신 이것을 채워도 돼요' });
  }
}

// ── 💬 댓글 ──
async function renderComments() {
  const root = $('tab-comments');
  if (needConnect(root)) return;
  const r = await api('GET', `/api/comments?view=${commentView}`);
  $('openCount').textContent = r.open ? `(${r.open})` : '';
  const filters = h('div', { class: 'filters' },
    h('button', { type: 'button', class: `chip${commentView === 'open' ? ' on' : ''}`, text: `답 안 한 것 ${r.open}`, onclick: () => { commentView = 'open'; renderComments(); } }),
    h('button', { type: 'button', class: `chip${commentView === 'all' ? ' on' : ''}`, text: '전체', onclick: () => { commentView = 'all'; renderComments(); } }),
    button('새 댓글 읽기', async () => { const x = await api('POST', '/api/comments/sync'); flash(`댓글 ${x.seen}개 확인 · 새 댓글 ${x.added}개`); await renderComments(); }),
    h('span', { class: 'muted', text: `마지막 읽기 ${when(r.syncedAt)}` }));
  const list = h('div', { class: 'card' });
  if (!r.rows.length) list.append(h('p', { class: 'muted', text: commentView === 'open' ? '답할 댓글이 없어요 🙂' : '아직 읽은 댓글이 없어요. 새 댓글 읽기를 눌러 주세요' }));
  for (const c of r.rows) list.append(commentItem(c));
  root.replaceChildren(filters, list);
}

function commentItem(c) {
  const box = h('div', { class: 'cmt' },
    h('div', { class: 'meta', text: `${c.video_title || '(영상)'} · ${c.author} · ${when(c.published_at)} · 좋아요 ${c.like_count} · 답글 ${c.reply_count}` }),
    h('div', { class: 'text', text: c.text }));
  if (c.posted_text) {
    box.append(h('div', { class: 'posted', text: `보드에서 올린 답글 (${when(c.posted_at)})\n${c.posted_text}` }));
    return box;
  }
  if (c.owner_replied) { box.append(h('span', { class: 'badge', text: '이미 답함' })); return box; }
  const ta = h('textarea', { rows: 2, placeholder: '답글을 쓰거나 AI 초안을 받아 고쳐 주세요(링크 · 연락처는 넣지 않아요)', maxlength: 300 });
  ta.value = c.draft ?? '';
  const row = h('div', { class: 'row' });
  if (status.ai.enabled) row.append(button('AI 초안', async () => {
    const x = await api('POST', `/api/comments/${encodeURIComponent(c.id)}/draft`);
    if (x.reply) ta.value = x.reply; else flash(`AI 가 답글을 쓰지 않았어요: ${x.skip}`, 'err');
  }));
  row.append(button('유튜브에 올리기', async () => {
    const text = ta.value.trim();
    if (!text) throw new Error('답글이 비었어요');
    if (!confirm(`이 답글을 유튜브에 공개로 올릴까요?\n\n${text}`)) return;
    await api('POST', `/api/comments/${encodeURIComponent(c.id)}/reply`, { text, confirm: true });
    flash('답글을 올렸어요');
    await renderComments();
  }, 'primary'));
  row.append(button(c.done ? '다시 답할 목록으로' : '답 안 하고 넘기기', async () => {
    await api('POST', `/api/comments/${encodeURIComponent(c.id)}/done`, { done: !c.done });
    await renderComments();
  }));
  box.append(ta, row);
  return box;
}

// ── 📝 영상 글 ──
const PRIV = { public: '공개', unlisted: '일부 공개', private: '비공개' };
async function renderVideos(force = false) {
  const root = $('tab-videos');
  if (needConnect(root)) return;
  const r = await api('GET', `/api/videos${force ? '?force=1' : ''}`);
  const list = h('div', { class: 'vlist' });
  for (const v of r.list) {
    const item = h('button', { type: 'button', class: 'vitem', onclick: () => { selectedVideo = v.id; openVideo(v.id); } },
      v.thumb ? h('img', { src: v.thumb, alt: '', loading: 'lazy' }) : h('div'),
      h('div', {}, h('div', { class: 't', text: v.title }),
        h('div', { class: 'muted' }, h('span', { class: 'badge', text: v.publishAt && v.privacyStatus === 'private' ? `예약 ${whenIso(v.publishAt)}` : (PRIV[v.privacyStatus] ?? v.privacyStatus) }),
          v.hasDraft ? h('span', { class: 'badge', text: '초안 있음' }) : null, `${whenIso(v.publishedAt)} · 조회 ${fmt.compact(v.views)}`)));
    list.append(item);
  }
  root.replaceChildren(
    h('div', { class: 'filters' }, button('영상 목록 새로 읽기', () => renderVideos(true)), h('span', { class: 'muted', text: `최근 50개 · ${when(r.at)} 읽음` })),
    h('div', { id: 'videoEditor' }),
    card('내 영상', '고칠 영상을 누르세요', r.list.length ? list : h('p', { class: 'muted', text: '영상이 없어요' })));
  if (selectedVideo && r.list.some(v => v.id === selectedVideo)) await openVideo(selectedVideo);
}

async function openVideo(id) {
  const r = await api('GET', `/api/videos/${encodeURIComponent(id)}`);
  const v = r.video, dr = r.draft;
  const ed = $('videoEditor');
  const notes = h('textarea', { rows: 4, placeholder: '영상 내용 메모: 간 곳 · 먹은 것 · 느낌 · 시간표(예: 0:00 도착 / 1:20 메뉴 / 4:05 총평)' });
  notes.value = dr?.notes ?? '';
  const sponsored = h('input', { type: 'checkbox' });
  sponsored.checked = Boolean(dr?.sponsored);
  const title = h('input', { type: 'text', maxlength: 100 });
  title.value = dr?.title || v.title;
  const desc = h('textarea', { rows: 10 });
  desc.value = dr?.description || v.description;
  const tags = h('input', { type: 'text', placeholder: '쉼표로 나눠서: 맛집, 서울, 브이로그' });
  tags.value = (dr?.tags?.length ? dr.tags : v.tags).join(', ');
  const canSchedule = v.privacyStatus === 'private';
  const pub = h('input', { type: 'datetime-local' });
  const opts = h('div', { class: 'opts' });
  const showAi = (ai, composed) => {
    opts.replaceChildren(h('div', { class: 'muted', text: '제목 후보 — 고르면 아래 제목 칸에 들어가요' }),
      ...[v.title, ...ai.titles].map((t, i) => {
        const rb = h('input', { type: 'radio', name: 'tt', value: String(i) });
        rb.addEventListener('change', () => { title.value = t; });
        return h('label', {}, rb, h('span', { text: i === 0 ? `(지금 제목) ${t}` : t }));
      }));
    if (composed !== undefined) desc.value = composed;
  };
  const tagList = () => tags.value.split(',').map(s => s.trim()).filter(Boolean);
  const body = () => ({ notes: notes.value, sponsored: sponsored.checked, title: title.value.trim(), description: desc.value, tags: tagList(), publishAt: canSchedule && pub.value ? new Date(pub.value).toISOString() : undefined });

  ed.replaceChildren(card(v.title, `${PRIV[v.privacyStatus] ?? v.privacyStatus} · ${whenIso(v.publishedAt)} · 조회 ${fmt.n(v.views)} · 길이 ${fmt.dur(v.durationSec)}`,
    h('div', { class: 'field' }, h('label', { text: '메모 (AI 가 이 메모에 있는 사실만 써요)' }), notes),
    h('label', { class: 'row' }, sponsored, h('span', { text: '협찬 · 유료 광고 포함 (설명 맨 위에 표시 문구를 넣어요. 유튜브 스튜디오의 "유료 프로모션" 체크는 직접 해 주세요)' })),
    h('div', { class: 'row', style: 'margin:8px 0' }, status.ai.enabled ? button('AI 초안 만들기', async () => {
      const x = await api('POST', `/api/videos/${encodeURIComponent(v.id)}/draft`, { notes: notes.value, sponsored: sponsored.checked });
      showAi(x.ai, x.composed);
      flash('AI 초안을 넣었어요. 고른 뒤 고쳐서 저장하거나 반영하세요');
    }) : h('span', { class: 'muted', text: 'AI 초안은 꺼져 있어요(.env AI_DRAFTS=1)' })),
    opts,
    h('div', { class: 'field' }, h('label', { text: '제목 (100자까지)' }), title),
    h('div', { class: 'field' }, h('label', { text: '설명' }), desc),
    h('div', { class: 'field' }, h('label', { text: '태그' }), tags),
    canSchedule ? h('div', { class: 'field' }, h('label', { text: v.publishAt ? `예약 공개 시간 (지금: ${whenIso(v.publishAt)}) — 바꿀 때만 넣기` : '예약 공개 시간 (비워 두면 그대로 비공개)' }), pub) : null,
    h('div', { class: 'row' },
      button('보드에만 저장', async () => { await api('POST', `/api/videos/${encodeURIComponent(v.id)}/save`, body()); flash('보드에 저장했어요(유튜브는 그대로)'); }),
      button('유튜브에 반영', async () => {
        const b = body(), changes = [];
        const send = { confirm: true };
        if (b.title !== v.title) { send.title = b.title; changes.push(`제목: ${v.title} → ${b.title}`); }
        if (b.description !== v.description) { send.description = b.description; changes.push('설명 바뀜'); }
        if (b.tags.join(',') !== v.tags.join(',')) { send.tags = b.tags; changes.push(`태그 ${b.tags.length}개`); }
        if (b.publishAt) { send.publishAt = b.publishAt; changes.push(`예약 공개: ${whenIso(b.publishAt)}`); }
        if (!changes.length) throw new Error('바뀐 것이 없어요');
        if (!confirm(`유튜브 영상에 바로 반영할까요?\n\n${changes.join('\n')}`)) return;
        await api('POST', `/api/videos/${encodeURIComponent(v.id)}/save`, { ...b, publishAt: undefined });
        await api('POST', `/api/videos/${encodeURIComponent(v.id)}/apply`, send);
        flash('유튜브에 반영했어요');
        await renderVideos();
      }, 'primary'))));
  if (dr?.ai) showAi(dr.ai);
  ed.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ── ⚙️ 연결 ──
const ACTION = { google_connect_start: '구글 연결 시작', google_connect: '구글 연결', google_disconnect: '구글 연결 끊기', reply_post: '답글 올림', video_update: '영상 글 반영', step_up: '비밀번호 재확인', post_unlock: '올리기 비밀번호 확인', post_pw_set: '올리기 비밀번호 정하기' };

/** 올리기 비밀번호 카드: 처음 정하기(로그인 비밀번호 재확인) · 바꾸기(지금 올리기 비밀번호 필요) */
function postPwCard(s) {
  const isSet = s.post.set;
  const pwInput = (ph, auto) => h('input', { type: 'password', autocomplete: auto, maxlength: 200, placeholder: ph });
  const old = pwInput('지금 올리기 비밀번호', 'current-password');
  const next = pwInput('새 올리기 비밀번호(10자 이상)', 'new-password');
  const again = pwInput('한 번 더', 'new-password');
  const save = button(isSet ? '바꾸기' : '정하기', async () => {
    if (next.value.length < 10) throw new Error('10자 이상으로 정해 주세요');
    if (next.value !== again.value) throw new Error('두 칸이 서로 달라요');
    await api('POST', '/api/post-password', isSet ? { old: old.value, next: next.value } : { next: next.value });
    flash(isSet ? '올리기 비밀번호를 바꿨어요' : '올리기 비밀번호를 정했어요. 이제 답글 올리기 · 영상 글 반영 때 이것을 넣어요');
    await renderSettings();
  }, 'primary');
  return card('올리기 비밀번호',
    isSet ? '정해져 있어요 · 답글 올리기 · 영상 글 반영은 이 비밀번호를 넣어야만 돼요(로그인 비밀번호로는 안 됨)'
      : '아직 없어요 · 정하기 전에는 답글 올리기 · 영상 글 반영이 막혀 있어요',
    h('p', { class: 'muted', text: '로그인 비밀번호와 다르게 정하고, 파일 · 채팅 어디에도 적지 마세요. 보드에는 되돌릴 수 없는 해시만 남아요. 잊으면 보드를 끄고 var 폴더의 post-password.json 을 지운 뒤 다시 정해요.' }),
    ...(isSet ? [h('div', { class: 'field' }, old)] : []),
    h('div', { class: 'field' }, next), h('div', { class: 'field' }, again), save);
}
async function renderSettings() {
  await loadStatus();
  const s = status, root = $('tab-settings');
  const g = h('div');
  const onThisPc = ['localhost', '127.0.0.1'].includes(location.hostname);
  if (!s.google.configured) {
    g.append(h('div', { class: 'notice', text: '.env 에 GOOGLE_CLIENT_ID · GOOGLE_CLIENT_SECRET 이 없어요. README 의 "구글 준비" 순서대로 넣고 보드를 다시 켜 주세요.' }));
  } else if (!s.google.connected) {
    g.append(h('p', { text: '아직 연결 전이에요. 유튜브 채널이 있는 구글 계정으로 연결하세요. 구글 화면에서 모든 항목에 체크해야 해요.' }));
    if (!onThisPc && s.google.redirectUri.startsWith('http://localhost')) g.append(h('div', { class: 'notice', text: '연결은 보드가 켜진 사무실 PC 에서 http://localhost 주소로 열어서 해 주세요(구글 규칙). 연결한 뒤에는 휴대폰에서도 그대로 써요.' }));
    g.append(button('구글 계정 연결', async () => { const x = await api('POST', '/api/google/connect'); location.href = x.url; }, 'primary'));
  } else {
    const ch = s.channel;
    g.append(h('p', {}, h('b', { text: ch?.title ?? '(채널 읽기 전)' }), ch ? ` · 구독자 ${ch.subscribers === null ? '비공개' : fmt.n(ch.subscribers)} · 영상 ${fmt.n(ch.videoCount)}개` : '', h('br'),
      h('span', { class: 'muted', text: `연결 ${when(s.google.connectedAt)} · 영상 ${when(s.sync.videosAt)} · 댓글 ${when(s.sync.commentsAt)} · 통계 ${when(s.sync.dashboardAt)} 읽음 · 자동 새로 읽기 ${s.sync.hours ? `${s.sync.hours}시간마다` : '끔'}` })));
    g.append(h('div', { class: 'row' },
      button('지금 새로 읽기', async () => { await api('POST', '/api/sync'); flash('새로 읽었어요'); await renderSettings(); }),
      button('연결 끊기', async () => {
        if (!confirm('구글 연결을 끊을까요? 이 PC 에 저장된 토큰을 지우고 구글에도 취소를 요청해요.')) return;
        const x = await api('POST', '/api/google/disconnect');
        flash(x.revoked ? '연결을 끊었어요' : '이 PC 에서는 지웠어요. 구글 계정 설정(보안 → 타사 앱)에서도 한 번 확인해 주세요', x.revoked ? 'ok' : 'err');
        await renderSettings();
      }, 'danger')));
  }
  g.append(h('p', { class: 'muted', text: `구글 OAuth "승인된 리디렉션 URI" 에 넣을 주소: ${s.google.redirectUri}` }));

  const q = h('div');
  meter(q, { label: '오늘 쓴 YouTube API 사용량', value: s.quota.today, goal: s.quota.limit, valueText: fmt.n(s.quota.today), goalText: fmt.n(s.quota.limit), note: '답글 1개 = 50 · 영상 글 반영 = 51 · 새로 읽기 ≈ 4~6 · 한국 시간 오후 4~5시에 다시 채워져요(통계 읽기는 따로 계산)' });

  const style = h('textarea', { rows: 2, maxlength: 300, placeholder: '예: 존댓말, 짧게, 이모지 1개, "감사합니다" 로 끝내기' });
  style.value = s.style ?? '';
  const aiCard = card('AI 초안', s.ai.enabled ? '켜짐 — 이 PC 의 Claude Code 로그인으로 만들어요. 자동으로 올리지는 않아요' : '꺼짐 — .env 에 AI_DRAFTS=1 을 넣고 다시 켜면 돼요',
    h('div', { class: 'field' }, h('label', { text: '답글 말투 메모' }), style),
    button('말투 저장', async () => { await api('POST', '/api/settings/style', { style: style.value }); flash('저장했어요'); }));

  const a = await api('GET', '/api/audit');
  const audit = h('div', { class: 'audit' }, a.rows.length ? a.rows.map(r => h('div', { text: `${when(r.at)} · ${ACTION[r.action] ?? r.action} · ${r.ok ? '성공' : '실패'}` })) : h('span', { class: 'muted', text: '아직 기록이 없어요' }));

  root.replaceChildren(card('구글 연결', '읽기: 채널 · 영상 · 댓글 · 통계 / 쓰기: 확인한 답글 · 확인한 영상 글만', g), postPwCard(s), card('사용량', null, q), aiCard, card('최근 기록', '밖으로 나간 일과 연결 변경(바꾸거나 지울 수 없음)', audit));
}

start().catch(e => { showLogin(); $('loginMsg').textContent = e.message; });
