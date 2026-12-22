// 그래프(라이브러리 없이 SVG/HTML). 글자는 모두 textContent 로만 넣는다(유튜브 제목 등은 바깥 데이터).
const NS = 'http://www.w3.org/2000/svg';

export const fmt = {
  n: (v) => Number(v ?? 0).toLocaleString('ko-KR'),
  compact: (v) => {
    const x = Number(v ?? 0), a = Math.abs(x);
    if (a >= 1e8) return (x / 1e8).toFixed(a >= 1e9 ? 0 : 1).replace(/\.0$/, '') + '억';
    if (a >= 1e4) return (x / 1e4).toFixed(a >= 1e5 ? 0 : 1).replace(/\.0$/, '') + '만';
    return x.toLocaleString('ko-KR');
  },
  hours: (min) => {
    const h = Number(min ?? 0) / 60;
    return (h >= 100 ? Math.round(h).toLocaleString('ko-KR') : h.toFixed(1)) + '시간';
  },
  dur: (sec) => {
    const s = Math.round(Number(sec ?? 0));
    return s >= 60 ? `${Math.floor(s / 60)}분 ${s % 60}초` : `${s}초`;
  },
  pct: (v, d = 0) => `${Number(v ?? 0).toFixed(d)}%`,
  day: (s) => {
    const p = String(s).split('-');
    return p.length === 3 ? `${Number(p[1])}/${Number(p[2])}` : p.length === 2 ? `${p[0].slice(2)}.${p[1]}` : String(s);
  },
};

export function h(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k === 'style') { // CSP(style-src 'self') 때문에 style 속성 대신 CSSOM 으로
      for (const decl of String(v).split(';')) { const i = decl.indexOf(':'); if (i > 0) e.style.setProperty(decl.slice(0, i).trim(), decl.slice(i + 1).trim()); }
    }
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return e;
}
function s(tag, attrs, parent) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs ?? {})) e.setAttribute(k, String(v));
  if (parent) parent.append(e);
  return e;
}

// ── 말풍선(하나만 씀) ──
let tipEl = null;
function tip() {
  if (!tipEl) { tipEl = h('div', { id: 'tip', class: 'hidden', role: 'status' }); document.body.append(tipEl); }
  return tipEl;
}
/** rows: [[이름, 값]] — 값이 먼저 눈에 띄게 굵게 */
export function showTip(x, y, title, rows) {
  const t = tip();
  t.replaceChildren(h('div', { class: 't', text: title }), ...rows.map(([k, v]) => h('div', { class: 'r' }, h('b', { text: v }), h('span', { class: 'muted', text: k }))));
  t.classList.remove('hidden');
  const w = t.offsetWidth, hh = t.offsetHeight;
  const left = Math.min(window.innerWidth - w - 8, Math.max(8, x + 14));
  const top = y - hh - 12 < 8 ? y + 16 : y - hh - 12;
  t.style.left = `${left}px`; t.style.top = `${top}px`;
}
export function hideTip() { tip().classList.add('hidden'); }
function tipFor(el, title, rows) {
  el.tabIndex = 0;
  const show = (ev) => {
    const r = el.getBoundingClientRect();
    showTip(ev?.clientX ?? r.left + r.width / 2, ev?.clientY ?? r.top, title, rows);
  };
  el.addEventListener('pointermove', show);
  el.addEventListener('pointerleave', hideTip);
  el.addEventListener('focus', () => show(null));
  el.addEventListener('blur', hideTip);
}

/** 표로 보기(그래프 값을 말풍선 없이도 볼 수 있게) */
export function tableView(headers, rows, numericFrom = 1) {
  return h('details', { class: 'table' }, h('summary', { text: '표로 보기' }),
    h('table', {}, h('thead', {}, h('tr', {}, headers.map((x, i) => h('th', { class: i >= numericFrom ? 'n' : '', text: x })))),
      h('tbody', {}, rows.map(r => h('tr', {}, r.map((c, i) => h('td', { class: i >= numericFrom ? 'n' : '', text: c })))))));
}

function niceTicks(max, count = 4) {
  if (!(max > 0)) return [0, 1];
  const raw = max / count, p = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map(m => m * p).find(st => st >= raw) ?? raw;
  const out = [];
  for (let v = 0; v <= max + step * 0.001; v += step) out.push(v);
  if (out[out.length - 1] < max) out.push(out[out.length - 1] + step);
  return out;
}

/** 날짜별 한 줄(면 채움 10%) + 십자선 말풍선. rows: [{x, y, tip:[[k,v]]}] */
export function areaChart(host, rows, opt = {}) {
  host.replaceChildren();
  host.classList.add('chart');
  if (!rows.length) { host.append(h('p', { class: 'muted', text: '아직 자료가 없어요' })); return; }
  const W = Math.max(280, host.clientWidth || 600), H = opt.height ?? 220;
  const m = { l: 44, r: 40, t: 12, b: 26 };
  const iw = W - m.l - m.r, ih = H - m.t - m.b;
  const max = Math.max(...rows.map(r => r.y));
  const ticks = niceTicks(max);
  const top = ticks[ticks.length - 1] || 1;
  const X = (i) => m.l + (rows.length === 1 ? iw / 2 : (i / (rows.length - 1)) * iw);
  const Y = (v) => m.t + ih - (v / top) * ih;
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, height: H, role: 'img', tabindex: 0, 'aria-label': opt.label ?? '그래프' }, host);
  for (const t of ticks) {
    s('line', { x1: m.l, x2: m.l + iw, y1: Y(t), y2: Y(t), class: t === 0 ? 'c-base' : 'c-grid' }, svg);
    s('text', { x: m.l - 6, y: Y(t) + 4, 'text-anchor': 'end', class: 'tick' }, svg).textContent = fmt.compact(t);
  }
  const every = Math.max(1, Math.ceil(rows.length / Math.max(2, Math.floor(iw / 70))));
  rows.forEach((r, i) => {
    if (i % every !== 0 && i !== rows.length - 1) return;
    if (i !== rows.length - 1 && rows.length - 1 - i < every * 0.6) return;
    s('text', { x: X(i), y: H - 6, 'text-anchor': i === 0 ? 'start' : i === rows.length - 1 ? 'end' : 'middle', class: 'tick' }, svg).textContent = opt.fmtX ? opt.fmtX(r.x) : r.x;
  });
  const pts = rows.map((r, i) => `${X(i).toFixed(1)},${Y(r.y).toFixed(1)}`);
  s('path', { d: `M${X(0)},${Y(0)} L${pts.join(' L')} L${X(rows.length - 1)},${Y(0)} Z`, class: 'c-area' }, svg);
  s('path', { d: `M${pts.join(' L')}`, class: 'c-line' }, svg);
  const last = rows.length - 1;
  s('circle', { cx: X(last), cy: Y(rows[last].y), r: 4, class: 'c-dot' }, svg);
  s('text', { x: X(last) + 8, y: Y(rows[last].y) + 4, class: 'endlabel' }, svg).textContent = fmt.compact(rows[last].y);

  const cross = s('line', { y1: m.t, y2: m.t + ih, class: 'c-base', visibility: 'hidden' }, svg);
  const dot = s('circle', { r: 4, class: 'c-dot', visibility: 'hidden' }, svg);
  const hit = s('rect', { x: m.l, y: 0, width: iw, height: H, class: 'c-hit' }, svg);
  let cur = -1;
  const showAt = (i, cx, cy) => {
    cur = i;
    const r = rows[i];
    cross.setAttribute('x1', X(i)); cross.setAttribute('x2', X(i)); cross.setAttribute('visibility', 'visible');
    dot.setAttribute('cx', X(i)); dot.setAttribute('cy', Y(r.y)); dot.setAttribute('visibility', 'visible');
    const b = svg.getBoundingClientRect();
    showTip(cx ?? b.left + (X(i) / W) * b.width, cy ?? b.top + (Y(r.y) / H) * b.height, opt.fmtTitle ? opt.fmtTitle(r.x) : r.x, r.tip ?? [[opt.yName ?? '값', fmt.n(r.y)]]);
  };
  const hide = () => { cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); hideTip(); };
  hit.addEventListener('pointermove', (ev) => {
    const b = svg.getBoundingClientRect();
    const x = ((ev.clientX - b.left) / b.width) * W;
    const i = Math.max(0, Math.min(rows.length - 1, Math.round(((x - m.l) / iw) * (rows.length - 1))));
    showAt(i, ev.clientX, ev.clientY);
  });
  hit.addEventListener('pointerleave', hide);
  svg.addEventListener('blur', hide);
  svg.addEventListener('keydown', (ev) => {
    if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
    ev.preventDefault();
    showAt(Math.max(0, Math.min(rows.length - 1, (cur < 0 ? last : cur) + (ev.key === 'ArrowLeft' ? -1 : 1))));
  });
}

/** 가로 막대(한 계열, 큰 순). items: [{label, value, valueText, tip:[[k,v]]}] */
export function hBars(host, items, opt = {}) {
  host.replaceChildren();
  if (!items.length) { host.append(h('p', { class: 'muted', text: opt.empty ?? '아직 자료가 없어요' })); return; }
  const max = Math.max(...items.map(i => i.value)) || 1;
  const grid = h('div', { class: 'hbars' });
  for (const it of items) {
    const lane = h('div', { class: 'lane', 'aria-label': `${it.label} ${it.valueText ?? fmt.n(it.value)}` },
      h('div', { class: 'fill', style: `width:${Math.max(0.5, (it.value / max) * 82).toFixed(2)}%` }),
      h('span', { class: 'val', text: it.valueText ?? fmt.compact(it.value) }));
    tipFor(lane, it.label, it.tip ?? [[opt.name ?? '값', it.valueText ?? fmt.n(it.value)]]);
    grid.append(h('div', { class: 'lab', title: it.label, text: it.label }), lane);
  }
  host.append(grid);
}

/** 하나를 나눈 굵은 띠(28px). parts: [{label, value, color}] — 칸 안에 비율, 아래 범례 */
export function segBar(host, parts, opt = {}) {
  host.replaceChildren();
  const total = parts.reduce((a, p) => a + p.value, 0);
  if (!total) { host.append(h('p', { class: 'muted', text: '아직 자료가 없어요' })); return; }
  const bar = h('div', { class: 'seg', role: 'img', 'aria-label': parts.map(p => `${p.label} ${Math.round((p.value / total) * 100)}%`).join(', ') });
  host.append(bar);
  for (const p of parts) {
    if (!p.value) continue;
    const share = (p.value / total) * 100;
    const blk = h('div', { style: `flex:${p.value} 1 0;background:${p.color}` });
    bar.append(blk);
    tipFor(blk, p.label, [[opt.name ?? '값', `${fmt.n(p.value)} (${share.toFixed(1)}%)`]]);
    requestAnimationFrame(() => { if (blk.clientWidth >= 44) blk.textContent = fmt.pct(share); });
  }
  host.append(h('div', { class: 'legend' }, parts.filter(p => p.value).map(p => h('span', {}, h('i', { style: `background:${p.color}` }), p.label))));
}

/** 목표까지 진행 막대 */
export function meter(host, { label, value, goal, valueText, goalText, note }) {
  const pct = goal > 0 ? Math.min(100, (Number(value ?? 0) / goal) * 100) : 0;
  host.append(h('div', { class: 'meter' },
    h('div', { class: 'top' }, h('span', { text: label }), h('span', {}, h('b', { text: valueText }), ` / ${goalText} (${pct.toFixed(pct < 10 ? 1 : 0)}%)`)),
    h('div', { class: 'track', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(pct), 'aria-label': label }, h('div', { style: `width:${pct}%` })),
    note ? h('div', { class: 'muted', text: note }) : null));
}

/** 숫자 타일: 값 + 지난 기간 대비 */
export function statTile({ label, value, valueText, prev, prevName, upGood = true }) {
  let delta = null;
  if (prev !== null && prev !== undefined) {
    if (prev === 0 && value === 0) delta = h('div', { class: 'delta flat', text: `${prevName}과 같음` });
    else if (prev === 0) delta = h('div', { class: 'delta flat', text: `${prevName}: 0` });
    else {
      const d = ((value - prev) / Math.abs(prev)) * 100;
      const dir = Math.abs(d) < 0.5 ? 'flat' : (d > 0) === upGood ? 'up' : 'down';
      delta = h('div', { class: `delta ${dir}`, text: `${d > 0 ? '▲' : d < 0 ? '▼' : '–'} ${Math.abs(d).toFixed(0)}% (${prevName} 대비)` });
    }
  }
  return h('div', { class: 'tile' }, h('div', { class: 'label', text: label }), h('div', { class: 'value', text: valueText }), delta);
}
