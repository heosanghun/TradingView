// ------------------------------------------------------------------
// Technical indicators ("studies" in TradingView's protocol: the REA capture
// shows create_study(... "Volume@tv-basicstudies-280", {length:20}) etc.).
//
// Each definition: { id, name, short(params), pane:'main'|'own', params:[...],
//   compute(bars, params) → { lines:[{id,color,data,type?}], markers?, fills?, polylines?, signals? } }
// lines     → lightweight-charts series (per-point `color` supported)
// markers   → series markers (labels such as "AL-BUY")
// fills     → band between two line ids, drawn on the overlay canvas
// polylines → connected points (zigzag), drawn on the overlay canvas
// signals   → latest buy/sell event for alerting
//
// Hull Suite (© MRonin), UT Bot Alerts, and RSI Swing Indicator (© BalintDavid)
// are JavaScript ports of the Pine Script v4 sources the user supplied
// (Mozilla Public License 2.0).
// ------------------------------------------------------------------

const val = (time, value) => ({ time, value });
const UP = '#089981', DOWN = '#f23645';

// ---- primitives over arrays -----------------------------------------------
function smaArr(a, len) { const out = new Array(a.length).fill(NaN); let s = 0; for (let i = 0; i < a.length; i++) { s += a[i]; if (i >= len) s -= a[i - len]; if (i >= len - 1) out[i] = s / len; } return out; }
function emaArr(a, len) { const out = new Array(a.length).fill(NaN); const k = 2 / (len + 1); let e = NaN; for (let i = 0; i < a.length; i++) { if (isNaN(a[i])) continue; e = isNaN(e) ? a[i] : a[i] * k + e * (1 - k); out[i] = e; } return out; }
function wmaArr(a, len) { len = Math.max(1, Math.round(len)); const out = new Array(a.length).fill(NaN); const norm = len * (len + 1) / 2; for (let i = len - 1; i < a.length; i++) { let s = 0, ok = true; for (let j = 0; j < len; j++) { const v = a[i - j]; if (isNaN(v)) { ok = false; break; } s += v * (len - j); } if (ok) out[i] = s / norm; } return out; }
const sub = (x, y) => x.map((v, i) => v - y[i]);
const mulc = (x, c) => x.map((v) => v * c);
function hmaArr(a, len) { return wmaArr(sub(mulc(wmaArr(a, Math.floor(len / 2)), 2), wmaArr(a, len)), Math.round(Math.sqrt(len))); }
function ehmaArr(a, len) { return emaArr(sub(mulc(emaArr(a, Math.floor(len / 2)), 2), emaArr(a, len)), Math.round(Math.sqrt(len))); }
function thmaArr(a, len) { return wmaArr(sub(sub(mulc(wmaArr(a, Math.floor(len / 3)), 3), wmaArr(a, Math.floor(len / 2))), wmaArr(a, len)), len); }
function atrArr(bars, len) { const out = new Array(bars.length).fill(NaN); let a = NaN; for (let i = 1; i < bars.length; i++) { const tr = Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - bars[i - 1].close), Math.abs(bars[i].low - bars[i - 1].close)); a = isNaN(a) ? tr : (a * (len - 1) + tr) / len; if (i >= len) out[i] = a; } return out; }
function rsiArr(bars, len, src = 'close') { const out = new Array(bars.length).fill(NaN); let ag = 0, al = 0; for (let i = 1; i < bars.length; i++) { const d = bars[i][src] - bars[i - 1][src]; const g = Math.max(d, 0), l = Math.max(-d, 0); if (i <= len) { ag += g / len; al += l / len; if (i === len) out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); continue; } ag = (ag * (len - 1) + g) / len; al = (al * (len - 1) + l) / len; out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); } return out; }
function rmaArr(a, len) { const out = new Array(a.length).fill(NaN); let r = NaN, n = 0, s = 0; for (let i = 0; i < a.length; i++) { if (isNaN(a[i])) continue; if (n < len) { s += a[i]; n++; if (n === len) r = s / len; } else r = (r * (len - 1) + a[i]) / len; if (!isNaN(r)) out[i] = r; } return out; }
function vwmaArr(a, vol, len) { const pv = a.map((v, i) => v * vol[i]); const n = smaArr(pv, len), d = smaArr(vol, len); return n.map((v, i) => (d[i] ? v / d[i] : NaN)); }
// Pine `ma(source, length, type)` switch used by the built-in SMA / BB scripts.
function maArr(a, len, type, vol) { switch (type) { case 'EMA': return emaArr(a, len); case 'SMMA (RMA)': return rmaArr(a, len); case 'WMA': return wmaArr(a, len); case 'VWMA': return vwmaArr(a, vol, len); default: return smaArr(a, len); } }
function stdevArr(a, len) { const out = new Array(a.length).fill(NaN); for (let i = len - 1; i < a.length; i++) { let s = 0, s2 = 0; for (let j = i - len + 1; j <= i; j++) { s += a[j]; s2 += a[j] * a[j]; } const m = s / len; out[i] = Math.sqrt(Math.max(0, s2 / len - m * m)); } return out; }
// plot(..., offset=n): shift values n bars to the right (negative = left); points shifted past the last bar are dropped.
function offsetLine(bars, arr, offset) { const out = []; for (let i = 0; i < arr.length; i++) { const j = i + offset; if (isNaN(arr[i]) || j < 0 || j >= bars.length) continue; out.push(val(bars[j].time, arr[i])); } return out; }
const MA_TYPES = ['SMA', 'EMA', 'SMMA (RMA)', 'WMA', 'VWMA'];
const toLine = (bars, arr, colorFn) => { const out = []; for (let i = 0; i < arr.length; i++) if (!isNaN(arr[i])) out.push(colorFn ? { time: bars[i].time, value: arr[i], color: colorFn(i) } : val(bars[i].time, arr[i])); return out; };
const closes = (bars, src = 'close') => bars.map((b) => (src === 'hl2' ? (b.high + b.low) / 2 : src === 'hlc3' ? (b.high + b.low + b.close) / 3 : src === 'ohlc4' ? (b.open + b.high + b.low + b.close) / 4 : b[src]));

// ---- classic indicators (exported for reuse) -------------------------------
export function sma(bars, len, src = 'close') { return toLine(bars, smaArr(closes(bars, src), len)); }
export function ema(bars, len, src = 'close') { return toLine(bars, emaArr(closes(bars, src), len)); }
export function bollinger(bars, len = 20, mult = 2, src = 'close') {
  const c = closes(bars, src); const basis = [], upper = [], lower = [];
  for (let i = len - 1; i < bars.length; i++) { let s = 0, s2 = 0; for (let j = i - len + 1; j <= i; j++) { s += c[j]; s2 += c[j] ** 2; } const m = s / len; const sd = Math.sqrt(Math.max(0, s2 / len - m * m)); basis.push(val(bars[i].time, m)); upper.push(val(bars[i].time, m + mult * sd)); lower.push(val(bars[i].time, m - mult * sd)); }
  return { basis, upper, lower };
}
export function rsi(bars, len = 14) { return toLine(bars, rsiArr(bars, len)); }
export function macd(bars, fast = 12, slow = 26, signalLen = 9) {
  const c = closes(bars); const ef = emaArr(c, fast), es = emaArr(c, slow); const m = ef.map((v, i) => v - es[i]); const sig = emaArr(m.map((v, i) => (i < slow - 1 ? NaN : v)), signalLen);
  const macdL = [], signal = [], hist = [];
  for (let i = slow - 1; i < bars.length; i++) { if (isNaN(sig[i])) continue; macdL.push(val(bars[i].time, m[i])); signal.push(val(bars[i].time, sig[i])); const h = m[i] - sig[i]; hist.push({ time: bars[i].time, value: h, color: h >= 0 ? 'rgba(8,153,129,.6)' : 'rgba(242,54,69,.6)' }); }
  return { macd: macdL, signal, hist };
}
export function vwap(bars) { const out = []; let pv = 0, v = 0, day = null; for (const b of bars) { const d = Math.floor(b.time / 86400); if (d !== day) { day = d; pv = 0; v = 0; } const tp = (b.high + b.low + b.close) / 3; pv += tp * b.volume; v += b.volume; out.push(val(b.time, v ? pv / v : tp)); } return out; }
export function stochastic(bars, kLen = 14, dLen = 3) {
  const k = []; for (let i = kLen - 1; i < bars.length; i++) { let hi = -Infinity, lo = Infinity; for (let j = i - kLen + 1; j <= i; j++) { hi = Math.max(hi, bars[j].high); lo = Math.min(lo, bars[j].low); } k.push(val(bars[i].time, hi === lo ? 50 : (bars[i].close - lo) / (hi - lo) * 100)); }
  const d = []; let s = 0; for (let i = 0; i < k.length; i++) { s += k[i].value; if (i >= dLen) s -= k[i - dLen].value; if (i >= dLen - 1) d.push(val(k[i].time, s / dLen)); }
  return { k, d };
}
export function atr(bars, len = 14) { return toLine(bars, atrArr(bars, len)); }

// ---- Hull Suite (port of "Hull Suite by MRonin", Pine v4) ------------------
export function hullSuite(bars, { mode = 'Hma', length = 55, lengthMult = 1, src = 'close', band = true } = {}) {
  const a = closes(bars, src); const len = Math.max(2, Math.round(length * lengthMult));
  const hull = mode === 'Ehma' ? ehmaArr(a, len) : mode === 'Thma' ? thmaArr(a, Math.floor(len / 2)) : hmaArr(a, len);
  const color = (i) => (i >= 2 && !isNaN(hull[i - 2]) ? (hull[i] > hull[i - 2] ? '#0db814' : '#b3121d') : '#ff9800');
  const mh = [], sh = [], markers = []; let signal = null;
  for (let i = 2; i < bars.length; i++) {
    if (isNaN(hull[i]) || isNaN(hull[i - 2])) continue;
    mh.push({ time: bars[i].time, value: hull[i], color: color(i) }); sh.push({ time: bars[i].time, value: hull[i - 2], color: color(i) });
    if (i >= 3 && !isNaN(hull[i - 3])) {
      const nowUp = hull[i] > hull[i - 2], prevUp = hull[i - 1] > hull[i - 3];
      if (nowUp && !prevUp) { markers.push({ time: bars[i].time, position: 'belowBar', color: UP, shape: 'arrowUp', text: 'AL-BUY' }); signal = { time: bars[i].time, side: 'buy', text: 'Hull trending up' }; }
      if (!nowUp && prevUp) { markers.push({ time: bars[i].time, position: 'aboveBar', color: DOWN, shape: 'arrowDown', text: 'SAT-SELL' }); signal = { time: bars[i].time, side: 'sell', text: 'Hull trending down' }; }
    }
  }
  return { lines: [{ id: 'MHULL', color: '#ff9800', data: mh, lineWidth: 2 }, { id: 'SHULL', color: '#ff9800', data: band ? sh : [], lineWidth: 2 }], markers, fills: band ? [{ upper: 'MHULL', lower: 'SHULL', alpha: 0.85 }] : [], signal };
}

// ---- UT Bot Alerts (port of the Pine v4 script) ---------------------------
export function utBot(bars, { key = 1, atrPeriod = 10, heikin = false, showStop = true } = {}) {
  let src = closes(bars);
  if (heikin) { const ha = []; let po = null, pc = null; for (const b of bars) { const c = (b.open + b.high + b.low + b.close) / 4; const o = po === null ? (b.open + b.close) / 2 : (po + pc) / 2; ha.push(c); po = o; pc = c; } src = ha; }
  const xatr = atrArr(bars, atrPeriod); const stop = new Array(bars.length).fill(NaN); const pos = new Array(bars.length).fill(0);
  const line = [], markers = []; let signal = null;
  for (let i = 1; i < bars.length; i++) {
    if (isNaN(xatr[i])) continue;
    const nLoss = key * xatr[i]; const prev = isNaN(stop[i - 1]) ? 0 : stop[i - 1];
    stop[i] = src[i] > prev && src[i - 1] > prev ? Math.max(prev, src[i] - nLoss) : src[i] < prev && src[i - 1] < prev ? Math.min(prev, src[i] + nLoss) : src[i] > prev ? src[i] - nLoss : src[i] + nLoss;
    pos[i] = src[i - 1] < prev && src[i] > prev ? 1 : src[i - 1] > prev && src[i] < prev ? -1 : pos[i - 1];
    line.push({ time: bars[i].time, value: stop[i], color: pos[i] === -1 ? DOWN : pos[i] === 1 ? UP : '#2962ff' });
    const prevStop = stop[i - 1]; if (isNaN(prevStop)) continue;
    const above = src[i - 1] <= prevStop && src[i] > stop[i], below = src[i - 1] >= prevStop && src[i] < stop[i];
    if (src[i] > stop[i] && above) { markers.push({ time: bars[i].time, position: 'belowBar', color: '#00bcd4', shape: 'arrowUp', text: 'Buy' }); signal = { time: bars[i].time, side: 'buy', text: 'UT Long' }; }
    if (src[i] < stop[i] && below) { markers.push({ time: bars[i].time, position: 'aboveBar', color: DOWN, shape: 'arrowDown', text: 'Sell' }); signal = { time: bars[i].time, side: 'sell', text: 'UT Short' }; }
  }
  // Pine barcolor(): 스탑 위에서 마감하면 초록, 아래면 빨강
  const barcolors = bars.map((_, i) => (isNaN(stop[i]) ? null : src[i] > stop[i] ? UP : src[i] < stop[i] ? DOWN : null));
  return { lines: [{ id: 'stop', color: '#2962ff', data: showStop ? line : [], lineWidth: 2 }], markers, signal, barcolors };
}

// ---- RSI Swing Indicator (port of "RSI Swing Indicator" by BalintDavid) -----
export function rsiSwing(bars, { length = 7, overbought = 70, oversold = 30, src = 'close' } = {}) {
  const r = rsiArr(bars, length, src);
  let laststate = 0, hh = bars[0]?.low ?? 0, ll = bars[0]?.high ?? 0;
  const labels = []; // {kind:'hh'|'ll', index, price}
  let labelhh = null, labelll = null, lastHH = 0, lastLL = 0;
  for (let i = 0; i < bars.length; i++) {
    if (isNaN(r[i])) continue;
    const b = bars[i]; const ob = r[i] >= overbought, os = r[i] <= oversold;
    if (laststate === 2 && ob) { hh = b.high; labelhh = { kind: 'hh', index: i, price: b.high }; labels.push(labelhh); lastLL = labelll ? labelll.price : 0; }
    if (laststate === 1 && os) { ll = b.low; labelll = { kind: 'll', index: i, price: b.low }; labels.push(labelll); lastHH = labelhh ? labelhh.price : 0; }
    if (ob) { if (b.high >= hh && labelhh) { hh = b.high; labelhh.index = i; labelhh.price = b.high; } laststate = 1; }
    if (os) { if (b.low <= ll && labelll) { ll = b.low; labelll.index = i; labelll.price = b.low; } laststate = 2; }
    if (laststate === 1 && labelhh && hh <= b.high) { hh = b.high; labelhh.index = i; labelhh.price = b.high; }
    if (laststate === 2 && labelll && ll >= b.low) { ll = b.low; labelll.index = i; labelll.price = b.low; }
    if (!labelhh && laststate === 1) { labelhh = { kind: 'hh', index: i, price: b.high }; labels.push(labelhh); hh = b.high; }
    if (!labelll && laststate === 2) { labelll = { kind: 'll', index: i, price: b.low }; labels.push(labelll); ll = b.low; }
  }
  // Label text: relation to the previous swing of the same kind (HH/LH, HL/LL)
  const markers = []; let prevHH = null, prevLL = null;
  for (const L of labels) {
    if (L.kind === 'hh') { L.text = prevHH !== null && prevHH < L.price ? 'HH' : prevHH === null ? 'HH' : 'LH'; prevHH = L.price; markers.push({ time: bars[L.index].time, position: 'aboveBar', color: DOWN, shape: 'arrowDown', text: L.text }); }
    else { L.text = prevLL !== null && prevLL < L.price ? 'HL' : prevLL === null ? 'LL' : 'LL'; prevLL = L.price; markers.push({ time: bars[L.index].time, position: 'belowBar', color: UP, shape: 'arrowUp', text: L.text }); }
  }
  markers.sort((a, b) => a.time - b.time);
  const polylines = [{ color: '#2962ff', width: 1, points: labels.slice().sort((a, b) => a.index - b.index).map((L) => ({ t: bars[L.index].time, p: L.price })) }];
  void lastHH; void lastLL;
  return { lines: [], markers, polylines };
}

// ---- Registry ------------------------------------------------------------------
const P = (key, label, def, extra = {}) => ({ key, label, default: def, type: typeof def === 'number' ? 'number' : typeof def === 'boolean' ? 'boolean' : 'select', ...extra });
const SRC = P('src', 'Source', 'close', { options: ['close', 'open', 'high', 'low', 'hl2', 'hlc3', 'ohlc4'] });
export const INDICATORS = [
  // Port of TradingView's built-in "Moving Average Simple" (Pine v5): MA + optional smoothing line.
  { id: 'sma', name: 'Moving Average Simple', short: (p) => `SMA ${p.length} ${p.src}`, pane: 'main', params: [P('length', 'Length', 9), SRC, P('offset', 'Offset', 0), P('smoothShow', 'Show smoothing line', false), P('smoothType', 'Smoothing method', 'SMA', { options: MA_TYPES }), P('smoothLength', 'Smoothing length', 5)],
    compute: (b, p) => { const out = smaArr(closes(b, p.src), p.length); const vol = b.map((x) => x.volume); const sm = maArr(out, p.smoothLength, p.smoothType, vol); return { lines: [{ id: 'MA', color: '#2962ff', data: offsetLine(b, out, p.offset | 0) }, { id: 'Smoothing', color: '#f37f20', data: p.smoothShow ? offsetLine(b, sm, p.offset | 0) : [] }] }; } },
  { id: 'ema', name: 'Moving Average Exponential', short: (p) => `EMA ${p.length} ${p.src}`, pane: 'main', params: [P('length', 'Length', 9), SRC, P('offset', 'Offset', 0)], compute: (b, p) => ({ lines: [{ id: 'EMA', color: '#2962ff', data: offsetLine(b, emaArr(closes(b, p.src), p.length), p.offset | 0) }] }) },
  { id: 'wma', name: 'Moving Average Weighted', short: (p) => `WMA ${p.length} ${p.src}`, pane: 'main', params: [P('length', 'Length', 9), SRC], compute: (b, p) => ({ lines: [{ id: 'WMA', color: '#2962ff', data: toLine(b, wmaArr(closes(b, p.src), p.length)) }] }) },
  // Port of TradingView's built-in "Bollinger Bands" (Pine v6): basis MA type, StdDev, offset, background fill.
  { id: 'bb', name: 'Bollinger Bands', short: (p) => `BB ${p.length} ${p.maType} ${p.src} ${p.mult}`, pane: 'main', params: [P('length', 'Length', 20), P('maType', 'Basis MA Type', 'SMA', { options: MA_TYPES }), SRC, P('mult', 'StdDev', 2), P('offset', 'Offset', 0)],
    compute: (b, p) => { const a = closes(b, p.src); const basis = maArr(a, p.length, p.maType, b.map((x) => x.volume)); const dev = stdevArr(a, p.length).map((d) => d * p.mult); const up = basis.map((v, i) => v + dev[i]), lo = basis.map((v, i) => v - dev[i]); const o = p.offset | 0; return { lines: [{ id: 'Basis', color: '#4caf50', lineWidth: 3, data: offsetLine(b, basis, o) }, { id: 'Upper', color: '#F23645', data: offsetLine(b, up, o) }, { id: 'Lower', color: '#089981', data: offsetLine(b, lo, o) }], fills: [{ upper: 'Upper', lower: 'Lower', color: '#2196f3', alpha: 0.05 }] }; } },
  { id: 'vwap', name: 'VWAP', short: () => 'VWAP', pane: 'main', params: [], compute: (b) => ({ lines: [{ id: 'vwap', color: '#ff6d00', data: vwap(b) }] }) },
  { id: 'hull', name: 'Hull Suite by MRonin', short: (p) => `Hull Suite ${p.mode} ${p.length} ${p.lengthMult}`, pane: 'main', params: [SRC, P('mode', 'Hull Variation', 'Hma', { options: ['Hma', 'Thma', 'Ehma'] }), P('length', 'Length', 55), P('lengthMult', 'Length multiplier', 1), P('band', 'Show as a Band', true), P('alerts', 'Alert on AL-BUY / SAT-SELL', true)], compute: (b, p) => hullSuite(b, p) },
  { id: 'utbot', name: 'UT Bot Alerts', short: (p) => `UT Bot Alerts ${p.key} ${p.atrPeriod}`, pane: 'main', params: [P('key', 'Key Value (sensitivity)', 1), P('atrPeriod', 'ATR Period', 10), P('heikin', '하이킨아시로 신호 계산', false), P('showStop', '스탑 라인 표시', true), P('barcolor', '봉 색칠', true), P('alerts', 'Alert on Buy / Sell', true)], compute: (b, p) => utBot(b, p) },
  { id: 'rsiswing', name: 'RSI Swing Indicator', short: (p) => `RSI Swing ${p.src} ${p.length} ${p.overbought} ${p.oversold}`, pane: 'main', params: [SRC, P('length', 'RSI Length', 7), P('overbought', 'RSI Overbought', 70), P('oversold', 'RSI Oversold', 30)], compute: (b, p) => rsiSwing(b, p) },
  { id: 'rsi', name: 'Relative Strength Index', short: (p) => `RSI ${p.length}`, pane: 'own', height: 110, levels: [30, 70], params: [P('length', 'Length', 14)], compute: (b, p) => ({ lines: [{ id: 'rsi', color: '#7e57c2', data: rsi(b, p.length) }] }) },
  { id: 'macd', name: 'MACD', short: (p) => `MACD ${p.fast} ${p.slow} ${p.signal}`, pane: 'own', height: 120, params: [P('fast', 'Fast length', 12), P('slow', 'Slow length', 26), P('signal', 'Signal smoothing', 9)], compute: (b, p) => { const r = macd(b, p.fast, p.slow, p.signal); return { lines: [{ id: 'hist', color: '#26a69a', type: 'histogram', data: r.hist }, { id: 'macd', color: '#2962ff', data: r.macd }, { id: 'signal', color: '#ff6d00', data: r.signal }] }; } },
  { id: 'stoch', name: 'Stochastic', short: (p) => `Stoch ${p.k} ${p.d}`, pane: 'own', height: 110, levels: [20, 80], params: [P('k', '%K length', 14), P('d', '%D smoothing', 3)], compute: (b, p) => { const r = stochastic(b, p.k, p.d); return { lines: [{ id: 'k', color: '#2962ff', data: r.k }, { id: 'd', color: '#ff6d00', data: r.d }] }; } },
  { id: 'stochrsi', name: 'Stochastic RSI', short: (p) => `Stoch RSI ${p.k} ${p.d} ${p.rsi} ${p.stoch}`, pane: 'own', height: 120, levels: [20, 50, 80], params: [P('k', 'K', 3), P('d', 'D', 3), P('rsi', 'RSI 길이', 14), P('stoch', '스토캐스틱 길이', 14)],
    compute: (b, p) => { const r = rsiArr(b, p.rsi); const raw = r.map((v, i) => { const w = r.slice(Math.max(0, i - p.stoch + 1), i + 1); if (w.length < p.stoch || w.some(isNaN)) return NaN; const lo = Math.min(...w), hi = Math.max(...w); return hi === lo ? 0 : (v - lo) / (hi - lo) * 100; }); const first = raw.findIndex((v) => !isNaN(v)); if (first < 0) return { lines: [{ id: 'k', color: '#2962ff', data: [] }, { id: 'd', color: '#ff6d00', data: [] }] }; const pad = new Array(first).fill(NaN); const k = smaArr(raw.slice(first), p.k); const f2 = p.k - 1; const d = smaArr(k.slice(f2), p.d); return { lines: [{ id: 'k', color: '#2962ff', data: toLine(b, [...pad, ...k]) }, { id: 'd', color: '#ff6d00', data: toLine(b, [...pad, ...new Array(f2).fill(NaN), ...d]) }] }; } },
  { id: 'atr', name: 'Average True Range', short: (p) => `ATR ${p.length}`, pane: 'own', height: 90, params: [P('length', 'Length', 14)], compute: (b, p) => ({ lines: [{ id: 'atr', color: '#f23645', data: atr(b, p.length) }] }) },
];
export const indicatorById = (id) => INDICATORS.find((i) => i.id === id);
export const defaultParams = (def) => Object.fromEntries((def.params || []).map((p) => [p.key, p.default]));

// Indicator templates (the second one mirrors the user's live TradingView layout).
export const TEMPLATES = [
  // 사용자의 실제 트레이딩뷰 화면(하이킨아시)과 같은 구성
  { id: 'mine', name: '내 차트 (Hull · UT Bot · RSI Swing · BB 200 · Stoch RSI)', items: [['bb', { length: 200, mult: 2 }], ['utbot', { key: 3, atrPeriod: 1, showStop: false }], ['rsiswing', { length: 7, overbought: 70, oversold: 30 }], ['hull', { mode: 'Hma', length: 55, lengthMult: 1 }], ['stochrsi', {}]] },
  { id: 'classic', name: '기본', items: [['sma', { length: 20 }], ['sma', { length: 50 }], ['sma', { length: 200 }], ['rsi', {}], ['macd', {}]] },
  { id: 'mronin', name: '스윙 (SMA 20 · BB 200 · UT Bot · RSI Swing · Hull)', items: [['sma', { length: 20 }], ['bb', { length: 200, mult: 2 }], ['utbot', { key: 3, atrPeriod: 1 }], ['rsiswing', { length: 7, overbought: 70, oversold: 30 }], ['hull', { mode: 'Hma', length: 55, lengthMult: 1 }]] },
];

// ---- Technicals summary (right panel gauge) -----------------------------------
export function technicalRating(bars) {
  if (bars.length < 60) return { score: 0, label: 'Neutral' };
  const c = bars[bars.length - 1].close; const cl = closes(bars);
  let votes = 0, n = 0;
  for (const len of [10, 20, 30, 50, 100, 200]) { if (bars.length < len) continue; const s = smaArr(cl, len), e = emaArr(cl, len); votes += c > s[s.length - 1] ? 1 : -1; votes += c > e[e.length - 1] ? 1 : -1; n += 2; }
  const rv = rsiArr(bars, 14).at(-1) ?? 50; votes += rv < 30 ? 1 : rv > 70 ? -1 : 0; n++;
  const m = macd(bars); const mh = m.hist[m.hist.length - 1]?.value ?? 0; votes += mh > 0 ? 1 : -1; n++;
  const st = stochastic(bars); const kv = st.k[st.k.length - 1]?.value ?? 50; votes += kv < 20 ? 1 : kv > 80 ? -1 : 0; n++;
  const score = votes / n;
  return { score, label: score > 0.5 ? 'Strong buy' : score > 0.1 ? 'Buy' : score < -0.5 ? 'Strong sell' : score < -0.1 ? 'Sell' : 'Neutral' };
}
