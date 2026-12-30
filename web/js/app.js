// ------------------------------------------------------------------
// REA TradingView — application controller.
// UI structure mirrors the accessibility tree REA captured from
// tradingview.com/chart (evidence/accessibility-tree.txt); the data flow
// mirrors the websocket session REA observed (evidence/websocket-frames.txt),
// now backed by real exchange feeds (js/data.js).
// ------------------------------------------------------------------
import { INTERVALS, intervalById, EXCHANGES, exchangeOf, parseId, makeId, symbolInfo, DEFAULT_WATCHLIST, loadHistory, probeExchanges } from './data.js';
import { INDICATORS, indicatorById, defaultParams, TEMPLATES, technicalRating } from './indicators.js';
import { DrawingLayer } from './drawings.js';
import { bot, initBot, refresh as refreshBot } from './bot.js';
import { initAi, renderAi } from './ai.js';

const LC = window.LightweightCharts;
const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));
const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } },
};

const CHART_TYPES = [
  { id: 'bars', name: '바' }, { id: 'candles', name: '캔들' }, { id: 'hollow', name: '할로우 캔들' },
  { id: 'line', name: '라인' }, { id: 'area', name: '에어리어' }, { id: 'baseline', name: '베이스라인' }, { id: 'heikin', name: '하이킨아시' },
];
const RANGES = { '1D': ['1m', 1440], '5D': ['5m', 1440], '1M': ['30m', 1488], '3M': ['1h', 2200], '6M': ['2h', 2200], 'YTD': ['1d', 0], '1Y': ['1d', 365], '5Y': ['1w', 261], 'ALL': ['1M', 240] };
const INITIAL_BARS = 1000;
const EXCHANGE_LINKS = {
  BINANCE: (i) => (i.perp ? `https://www.binance.com/en/futures/${i.base}${i.quote}` : `https://www.binance.com/en/trade/${i.base}_${i.quote}`),
  BYBIT: (i) => `https://www.bybit.com/trade/spot/${i.base}/${i.quote}`,
  OKX: (i) => `https://www.okx.com/trade-spot/${i.symbol.toLowerCase()}`,
  UPBIT: (i) => `https://upbit.com/exchange?code=CRIX.UPBIT.${i.symbol}`,
  BITHUMB: (i) => `https://www.bithumb.com/react/trade/order/${i.base}-${i.quote}`,
  COINBASE: (i) => `https://www.coinbase.com/advanced-trade/spot/${i.symbol}`,
  INDEX: () => "https://kr.tradingview.com/symbols/BTCUSD/",
  DEMO: () => '#',
};

// ---------------------------------------------------------------- state
const saved = LS.get('rea-tv:layout', {});
const migrateId = (s) => (s && !s.includes(':') ? `BINANCE:${s}` : s);
function migrateStudyId(s) { const m = /^(sma|ema)(\d+)$/.exec(s); if (m) return { id: m[1], params: { length: +m[2] } }; return indicatorById(s) ? { id: s, params: {} } : null; }
const state = {
  symbol: migrateId(saved.symbol) || 'INDEX:BTCUSD',
  interval: saved.interval || '1h',
  chartType: saved.chartType || 'heikin',
  theme: saved.theme || 'dark',
  tz: saved.tz || 'local',
  // [{id, params}] — older layouts stored plain ids like "sma20"
  indicators: (saved.indicators || []).map((x) => (typeof x === 'string' ? migrateStudyId(x) : x)).filter(Boolean),
  legendCollapsed: saved.legendCollapsed !== false,
  volume: saved.volume !== false,
  settings: { grid: true, up: '#089981', down: '#f23645', priceLine: true, wick: false, ...(saved.settings || {}) },
  watchlist: LS.get('rea-tv:watchlist', null) || DEFAULT_WATCHLIST.map((g) => ({ ...g, ids: [...g.ids] })),
  bars: [],            // raw UTC bars for current symbol/interval
  dailyBars: [],       // for performance card
  alerts: (LS.get('rea-tv:alerts', [])).map((a) => ({ ...a, symbol: migrateId(a.symbol) })),
  replay: null,
  loadingMore: false,
  noMoreHistory: false,
  rangeReady: false,
  bid: null, ask: null,
  quotes: new Map(),   // id → quote
  book: { bids: [], asks: [] },
  trades: [],
  status: new Map(),   // exchange id → 'open' | 'reconnecting' | 'error' | 'polling' | 'closed'
  reachable: null,
};
let chart, mainSeries, volSeries, drawing;
const studies = new Map(); // uid → {uid, def, params, series, hidden, lastSignal}
let studySeq = 0;
const alertLines = new Map();
const streams = new Map(); // exchange id → handle
let undoStack = [], redoStack = [], suppressHistory = false, loadToken = 0;

// ---------------------------------------------------------------- helpers
const cur = () => { const p = parseId(state.symbol); return { ...p, ex: EXCHANGES[p.exchange] || EXCHANGES.BINANCE, info: symbolInfo(state.symbol) }; };
const tzShift = () => (state.tz === 'local' ? -new Date().getTimezoneOffset() * 60 : 0);
const toChart = (b) => ({ ...b, time: b.time + tzShift() });
const sec = () => intervalById(state.interval).sec;
const colorsFor = () => ({ up: state.settings.up, down: state.settings.down });
const themeVars = () => { const cs = getComputedStyle(document.body); const v = (n) => cs.getPropertyValue(n).trim(); return { bg: v('--bg'), text: v('--text'), text2: v('--text-2'), border: v('--border'), grid: v('--grid'), accent: v('--accent'), panel: v('--panel') }; };
function toast(msg, cls = '') { const t = document.createElement('div'); t.className = `toast ${cls}`; t.textContent = msg; $('#toasts').appendChild(t); setTimeout(() => t.remove(), 3500); }
function fmtNum(n, d = 2) { if (!isFinite(n)) return '—'; const a = Math.abs(n); if (a >= 1e12) return (n / 1e12).toFixed(2) + ' T'; if (a >= 1e9) return (n / 1e9).toFixed(2) + ' B'; if (a >= 1e6) return (n / 1e6).toFixed(2) + ' M'; if (a >= 1e3) return (n / 1e3).toFixed(2) + ' K'; return n.toFixed(d); }
function fmtPct(p) { return (p >= 0 ? '+' : '') + p.toFixed(2) + '%'; }
function fmtDur(s) { if (s < 0) s = 0; const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60), ss = Math.floor(s % 60); const pad = (n) => String(n).padStart(2, '0'); return d ? `${d}d ${pad(h)}:${pad(m)}:${pad(ss)}` : `${pad(h)}:${pad(m)}:${pad(ss)}`; }
// Precision: KRW markets quote whole won above ~100; USD-style quotes keep 2–8 decimals.
function precisionFor(price, quote = cur().info.quote) {
  const a = Math.abs(price);
  if (quote === 'KRW' || quote === 'JPY') return a >= 100 ? 0 : a >= 1 ? 1 : 2;
  return a >= 1000 ? 2 : a >= 1 ? 2 : a >= 0.01 ? 4 : a >= 0.0001 ? 6 : 8;
}
const fmtQ = (v, ref, quote) => { if (!isFinite(v)) return '—'; const d = precisionFor(ref, quote); return v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }); };
const fmtP = (v) => fmtQ(v, v);
function heikin(bars) { const out = []; let po = null, pc = null; for (const b of bars) { const c = (b.open + b.high + b.low + b.close) / 4; const o = po === null ? (b.open + b.close) / 2 : (po + pc) / 2; out.push({ ...b, open: o, close: c, high: Math.max(b.high, o, c), low: Math.min(b.low, o, c) }); po = o; pc = c; } return out; }
const UNIT = { m: '분', h: '시', d: '날', w: '주', M: '달' };
function intervalLabel(iv = state.interval) { return iv.slice(0, -1) + UNIT[iv.at(-1)]; }
function drawKey() { return `rea-tv:drawings:${state.symbol}`; }
function allWatchIds() { return [...new Set([...state.watchlist.flatMap((g) => g.ids), state.symbol])]; }

// ---------------------------------------------------------------- chart
function chartOptions() {
  const t = themeVars();
  return {
    autoSize: true,
    layout: { background: { type: 'solid', color: t.bg }, textColor: t.text2, fontFamily: getComputedStyle(document.body).fontFamily, panes: { separatorColor: t.border, separatorHoverColor: 'rgba(41,98,255,.2)', enableResize: true }, attributionLogo: false },
    grid: { vertLines: { color: state.settings.grid ? t.grid : 'transparent' }, horzLines: { color: state.settings.grid ? t.grid : 'transparent' } },
    crosshair: { mode: LC.CrosshairMode.Normal, vertLine: { labelBackgroundColor: t.text2 }, horzLine: { labelBackgroundColor: t.text2 } },
    rightPriceScale: { borderColor: t.border, scaleMargins: { top: 0.08, bottom: 0.22 } },
    timeScale: { borderColor: t.border, timeVisible: true, secondsVisible: false, rightOffset: 6, barSpacing: 8, minBarSpacing: 1 },
    localization: { locale: 'en-US', priceFormatter: (p) => fmtQ(p, state.bars[state.bars.length - 1]?.close ?? p) },
  };
}

function createChart() {
  chart = LC.createChart($('#chart'), chartOptions());
  volSeries = chart.addSeries(LC.HistogramSeries, { priceScaleId: 'vol', priceFormat: { type: 'volume' }, priceLineVisible: false, lastValueVisible: false }, 0);
  volSeries.priceScale().applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });
  createMainSeries();
  drawing = new DrawingLayer({
    canvas: $('#draw-layer'), chart,
    getSeries: () => mainSeries, getBars: () => studyBars(), getIntervalSec: sec, formatPrice: fmtP,
    onChange: (list) => { if (!suppressHistory) { undoStack.push(LS.get(drawKey(), [])); redoStack = []; updateUndo(); } LS.set(drawKey(), list); renderObjects(); },
    onMeasure: showMeasure, onSelect: () => renderObjects(), theme: { ...themeVars() },
    onToolChange: (tool) => $$('#left-toolbar .tool').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tool === tool))),
  });
  new ResizeObserver(() => drawing.resize()).observe($('#chart-wrap'));
  chart.subscribeCrosshairMove((p) => updateLegend(p.time ? p : null));
  chart.subscribeClick(onChartClick);
  chart.timeScale().subscribeVisibleLogicalRangeChange((r) => { if (r && r.from < 80) loadMoreHistory(); });
}

function createMainSeries() {
  if (mainSeries) chart.removeSeries(mainSeries);
  const { up, down } = colorsFor(); const t = themeVars();
  const common = { priceLineVisible: state.settings.priceLine, lastValueVisible: true };
  switch (state.chartType) {
    case 'bars': mainSeries = chart.addSeries(LC.BarSeries, { ...common, upColor: up, downColor: down, thinBars: false }, 0); break;
    case 'line': mainSeries = chart.addSeries(LC.LineSeries, { ...common, color: t.accent, lineWidth: 2 }, 0); break;
    case 'area': mainSeries = chart.addSeries(LC.AreaSeries, { ...common, lineColor: t.accent, topColor: 'rgba(41,98,255,.4)', bottomColor: 'rgba(41,98,255,.02)', lineWidth: 2 }, 0); break;
    case 'baseline': mainSeries = chart.addSeries(LC.BaselineSeries, { ...common, baseValue: { type: 'price', price: state.bars[0]?.close ?? 0 }, topLineColor: up, topFillColor1: 'rgba(8,153,129,.35)', topFillColor2: 'rgba(8,153,129,.03)', bottomLineColor: down, bottomFillColor1: 'rgba(242,54,69,.03)', bottomFillColor2: 'rgba(242,54,69,.35)' }, 0); break;
    case 'hollow': mainSeries = chart.addSeries(LC.CandlestickSeries, { ...common, upColor: 'rgba(0,0,0,0)', downColor: down, borderUpColor: up, borderDownColor: down, wickUpColor: up, wickDownColor: down }, 0); break;
    default: mainSeries = chart.addSeries(LC.CandlestickSeries, { ...common, upColor: up, downColor: down, borderVisible: false, wickVisible: state.settings.wick, wickUpColor: up, wickDownColor: down }, 0);
  }
  applyPriceFormat(); botLine = null; drawBotLine();
}
function applyPriceFormat() {
  const last = state.bars[state.bars.length - 1]?.close; if (!last) return;
  const precision = precisionFor(last);
  const pf = { priceFormat: { type: 'price', precision, minMove: precision ? 1 / 10 ** precision : 1 } };
  mainSeries.applyOptions(pf);
  for (const st of studies.values()) if (st.def.pane === 'main') for (const s of st.series) s.applyOptions(pf);
}

function sourceBars() { return state.replay ? state.bars.slice(0, state.replay.index + 1) : state.bars; }
function chartBars() { return sourceBars().map(toChart); }
// 트레이딩뷰처럼 하이킨아시 차트에서는 지표도 하이킨아시 봉으로 계산한다.
function studyBars() { const b = chartBars(); return state.chartType === 'heikin' ? heikin(b) : b; }
function mainData() {
  const src = studyBars();
  if (['line', 'area', 'baseline'].includes(state.chartType)) return src.map((x) => ({ time: x.time, value: x.close }));
  const ut = [...studies.values()].find((s) => s.def.id === 'utbot' && !s.hidden && s.params.barcolor);
  if (!ut || !['heikin', 'candles'].includes(state.chartType)) return src;
  const colors = ut.def.compute(src, ut.params).barcolors;
  return src.map((x, i) => (colors[i] ? { ...x, color: colors[i], wickColor: colors[i] } : x));
}
function refreshBarColors(st) { if (st?.def.id === 'utbot') mainSeries.setData(mainData()); }
function volData(bars) { const { up, down } = colorsFor(); return bars.map((b) => ({ time: b.time, value: b.volume, color: b.close >= b.open ? up + '66' : down + '66' })); }
function setAllData() {
  mainSeries.setData(mainData());
  volSeries.setData(state.volume ? volData(studyBars()) : []);
  recomputeStudies(); applyPriceFormat(); updateLegend(null); updateWatermark();
}
function updateLastBar(bar) {
  const b = toChart(bar);
  // historical=true lets lightweight-charts v5 patch an already-plotted (older) bar, e.g. after REST reconciliation
  const last = mainSeries.data().at(-1); const historical = !!last && b.time < last.time;
  const at = (all) => (historical ? all.find((x) => x.time === b.time) : null) || all.at(-1);
  mainSeries.update(at(mainData()), historical);
  if (state.volume) volSeries.update(volData([at(studyBars())])[0], historical);
}
// Apply a live/reconciled bar to state + chart. Returns true if accepted.
function applyBar(bar) {
  const last = state.bars[state.bars.length - 1];
  if (!last || bar.time > last.time) {
    if (last && bar.time - last.time > sec() * 1.5 && bar.time - last.time < sec() * 50) {
      // fill skipped bars with flat candles so the series stays continuous
      for (let t = last.time + sec(); t < bar.time; t += sec()) { const f = { time: t, open: last.close, high: last.close, low: last.close, close: last.close, volume: 0 }; state.bars.push(f); updateLastBar(f); }
    }
    if (last) checkAlerts(last.close, bar.close);
    state.bars.push(bar);
  } else if (bar.time === last.time) { checkAlerts(last.close, bar.close); state.bars[state.bars.length - 1] = bar; }
  else { const i = state.bars.findIndex((x) => x.time === bar.time); if (i < 0) return false; state.bars[i] = bar; }
  updateLastBar(bar); recomputeStudies(true); updateLegend(null);
  return true;
}
// Exchanges without a kline stream: build the live bar from trades.
function applyTradeToBar(tr) {
  const t = Math.floor(tr.time / 1000); const start = Math.floor(t / sec()) * sec();
  const last = state.bars[state.bars.length - 1]; if (!last || start < last.time) return;
  if (start > last.time) applyBar({ time: start, open: tr.price, high: tr.price, low: tr.price, close: tr.price, volume: tr.qty });
  else applyBar({ ...last, close: tr.price, high: Math.max(last.high, tr.price), low: Math.min(last.low, tr.price), volume: last.volume + tr.qty });
}

let studyTimer = 0;
// Compute one study and push its lines / overlays (fills, zigzags, labels) to the chart.
function applyStudy(st, bars, notify = false) {
  const r = st.def.compute(bars, st.params); st.result = r;
  r.lines.forEach((ln, i) => st.series[i]?.setData(st.hidden ? [] : ln.data));
  const overlays = [];
  if (!st.hidden) {
    for (const f of r.fills || []) { const up = r.lines.find((l) => l.id === f.upper)?.data || [], lo = r.lines.find((l) => l.id === f.lower)?.data || []; overlays.push({ kind: 'fill', upper: up, lower: lo, color: f.color, alpha: f.alpha }); }
    for (const p of r.polylines || []) overlays.push({ kind: 'polyline', points: p.points, color: p.color, width: p.width });
    if (r.markers?.length) overlays.push({ kind: 'labels', size: st.def.id === 'rsiswing' ? 'tiny' : 'small', items: r.markers.map((m) => ({ t: m.time, position: m.position === 'aboveBar' ? 'above' : 'below', color: m.color, text: m.text, shape: st.def.id === 'hull' ? 'triangle' : 'label', textColor: st.def.id === 'hull' ? undefined : '#fff' })) });
  }
  st.overlays = overlays;
  // Pine alertcondition(): notify when a new signal lands on the latest bar.
  if (notify && r.signal && st.params.alerts !== false) {
    const lastT = bars[bars.length - 1]?.time;
    if (r.signal.time === lastT && st.lastSignal !== r.signal.time) { st.lastSignal = r.signal.time; const msg = `${st.def.short(st.params)}: ${r.signal.text} (${cur().symbol} ${intervalLabel()})`; toast(msg, r.signal.side === 'buy' ? 'buy' : 'alert'); if ('Notification' in window && Notification.permission === 'granted') new Notification('REA TradingView', { body: msg }); }
    else if (st.lastSignal === undefined) st.lastSignal = r.signal.time; // don't fire for historical signals on load
  }
}
function pushOverlays() { drawing.setStudyOverlays([...[...studies.values()].flatMap((s) => s.overlays || []), ...botOverlays()]); }

// 자동매매 체결을 차트에 표시한다(봇이 거래하는 종목일 때만).
let botLine = null, botKey = '';
const botHere = () => bot.state && (state.symbol === `BYBIT:${bot.state.symbol}` || (bot.state.signals === 'usd' && state.symbol === 'INDEX:BTCUSD'));
function botOverlays() {
  if (!botHere() || !bot.state.trades.length) return [];
  const bars = chartBars(); const items = [];
  for (const t of bot.state.trades) {
    const at = Math.floor(new Date(t.time.replace(' ', 'T')).getTime() / 1000) + tzShift();
    let i = bars.length - 1; while (i >= 0 && bars[i].time > at) i--;
    if (i >= 0) items.push({ t: bars[i].time, position: t.side === 'Buy' ? 'below' : 'above', color: t.side === 'Buy' ? '#2962ff' : '#ff6d00', text: t.side === 'Buy' ? '봇 매수' : '봇 매도', shape: 'label', textColor: '#fff' });
  }
  return [{ kind: 'labels', size: 'small', gap: 26, items }];
}
function drawBotLine() {
  if (botLine) { mainSeries.removePriceLine(botLine); botLine = null; }
  if (botHere() && bot.state.qty) botLine = mainSeries.createPriceLine({ price: bot.state.cost / bot.state.qty * (state.symbol === 'INDEX:BTCUSD' && bot.state.index ? bot.state.index / bot.state.price : 1), color: '#2962ff', lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: '봇 매수가' });
}
// 봇의 매매 기준 봉이 바뀌면 차트도 한 번 그 봉으로 맞춘다. 그 뒤 직접 고른 봉은 건드리지 않는다.
function followBotFrame(s) {
  const frame = s.settings.strategy.startsWith('5m') ? '5m' : '1h';
  if (LS.get('rea-tv:bot-frame', '1h') === frame) return;
  LS.set('rea-tv:bot-frame', frame);
  if (botHere() && !new URLSearchParams(location.search).get('interval')) setInterval_(frame);
}
function onBotUpdate(s) {
  followBotFrame(s);
  const key = `${state.symbol}|${!!s.index}|${s.trades.length}|${s.trades.at(-1)?.time}|${s.qty}`; if (key === botKey || !mainSeries) return;
  botKey = key; pushOverlays(); drawBotLine();
}
function recomputeStudies(throttle = false, notify = false) {
  if (throttle) { if (studyTimer) return; studyTimer = setTimeout(() => { studyTimer = 0; recomputeStudies(false, true); }, 600); return; }
  const bars = studyBars();
  for (const st of studies.values()) applyStudy(st, bars, notify);
  pushOverlays(); renderStudyLegends();
}
function addStudy(defId, params = {}) {
  const def = indicatorById(defId); if (!def) return null;
  const uid = `${defId}#${++studySeq}`; const p = { ...defaultParams(def), ...params };
  const paneIndex = def.pane === 'own' ? chart.panes().length : 0;
  const result = def.compute(studyBars(), p);
  const series = result.lines.map((ln) => {
    const opts = { color: ln.color, lineWidth: ln.lineWidth || 1.5, priceLineVisible: false, lastValueVisible: def.pane === 'own', crosshairMarkerVisible: false, priceScaleId: 'right' };
    const s = ln.type === 'histogram' ? chart.addSeries(LC.HistogramSeries, { ...opts, priceFormat: { type: 'price', precision: 4, minMove: 0.0001 } }, paneIndex) : chart.addSeries(LC.LineSeries, opts, paneIndex);
    return s;
  });
  if (def.pane === 'own') { try { chart.panes()[paneIndex].setHeight(def.height || 110); } catch { /* ignore */ } if (def.levels) for (const lv of def.levels) series[0].createPriceLine({ price: lv, color: '#787b86', lineWidth: 1, lineStyle: 2, axisLabelVisible: false }); }
  const st = { uid, def, params: p, series, hidden: false };
  studies.set(uid, st); applyStudy(st, studyBars()); refreshBarColors(st); pushOverlays();
  renderStudyLegends(); renderObjects(); applyPriceFormat();
  return uid;
}
function removeStudy(uid) {
  const st = studies.get(uid); if (!st) return;
  const paneIdx = st.series[0]?.getPane?.()?.paneIndex?.();
  for (const s of st.series) chart.removeSeries(s);
  studies.delete(uid); refreshBarColors(st); pushOverlays();
  if (st.def.pane === 'own' && paneIdx > 0) { try { if (!chart.panes()[paneIdx].getSeries().length) chart.removePane(paneIdx); } catch { /* ignore */ } }
  renderStudyLegends(); renderObjects();
}
function toggleStudy(uid) { const st = studies.get(uid); if (!st) return; st.hidden = !st.hidden; applyStudy(st, studyBars()); refreshBarColors(st); pushOverlays(); renderStudyLegends(); renderObjects(); }
function clearStudies() { for (const uid of [...studies.keys()]) removeStudy(uid); }
function applyTemplate(tpl) { clearStudies(); for (const [id, p] of tpl.items) addStudy(id, p); setVolume(true); toast(`템플릿 적용: ${tpl.name}`); }

// Study settings dialog (Pine `input()` equivalents)
let settingsUid = null;
function openStudySettings(uid) {
  const st = studies.get(uid); if (!st) return; settingsUid = uid;
  $('#modal-study .modal-head b').textContent = st.def.name;
  $('#study-fields').innerHTML = st.def.params.map((p) => {
    const v = st.params[p.key];
    const input = p.type === 'boolean' ? `<input type="checkbox" data-key="${p.key}" ${v ? 'checked' : ''} />` : p.type === 'select' ? `<select class="select" data-key="${p.key}">${p.options.map((o) => `<option ${o === v ? 'selected' : ''}>${o}</option>`).join('')}</select>` : `<input type="number" step="any" data-key="${p.key}" value="${v}" />`;
    return `<label class="field row"><span>${p.label}</span>${input}</label>`;
  }).join('') || '<div class="list-empty">설정할 항목이 없습니다.</div>';
  openModal('modal-study');
}
$('#study-fields').addEventListener('change', (e) => {
  const st = studies.get(settingsUid); const el = e.target; if (!st || !el.dataset.key) return;
  const p = st.def.params.find((x) => x.key === el.dataset.key);
  st.params[p.key] = p.type === 'boolean' ? el.checked : p.type === 'number' ? (isFinite(+el.value) ? +el.value : p.default) : el.value;
  applyStudy(st, studyBars()); refreshBarColors(st); pushOverlays(); renderStudyLegends(); renderObjects();
});
$('#study-reset').addEventListener('click', () => { const st = studies.get(settingsUid); if (!st) return; st.params = defaultParams(st.def); applyStudy(st, studyBars()); refreshBarColors(st); pushOverlays(); renderStudyLegends(); openStudySettings(settingsUid); });
let watermark = null;
function updateWatermark() {
  if (typeof LC.createTextWatermark !== 'function') return;
  try { const opts = { horzAlign: 'center', vertAlign: 'center', lines: [{ text: `${cur().symbol} · ${intervalLabel()}`, color: 'rgba(120,123,134,.16)', fontSize: 44, fontStyle: 'bold' }] }; if (!watermark) watermark = LC.createTextWatermark(chart.panes()[0], opts); else watermark.applyOptions(opts); } catch { /* ignore */ }
}

// ---------------------------------------------------------------- legend
function updateLegend(param) {
  const bars = studyBars(); if (!bars.length) return;
  let bar = bars[bars.length - 1], prev = bars[bars.length - 2];
  if (param?.time) { const i = bars.findIndex((b) => b.time === param.time); if (i >= 0) { bar = bars[i]; prev = bars[i - 1]; } }
  const ref = prev ? prev.close : bar.open; const chg = bar.close - ref; const pct = ref ? chg / ref * 100 : 0; const cls = chg >= 0 ? 'up' : 'down';
  $('#ohlc').innerHTML = `<span class="${cls}"><b>시</b>${fmtP(bar.open)}</span><span class="${cls}"><b>고</b>${fmtP(bar.high)}</span><span class="${cls}"><b>저</b>${fmtP(bar.low)}</span><span class="${cls}"><b>종</b>${fmtP(bar.close)}</span><span class="${cls}">${chg >= 0 ? '+' : ''}${fmtQ(chg, bar.close)} (${fmtPct(pct)})</span>`;
  renderStudyLegends(param);
}
function renderStudyLegends(param) {
  const bars = studyBars(); const el = $('#study-legends'); if (!bars.length) { el.innerHTML = ''; return; }
  let idx = bars.length - 1; if (param?.time) { const i = bars.findIndex((b) => b.time === param.time); if (i >= 0) idx = i; }
  const rows = []; const t = bars[idx].time;
  if (state.volume) rows.push({ id: 'vol', name: `볼륨 · ${cur().info.base}`, val: `<span class="${bars[idx].close >= bars[idx].open ? 'up' : 'down'}">${fmtNum(bars[idx].volume)}</span>`, hidden: false });
  for (const [uid, st] of studies) {
    // values at the crosshair bar, read from the last computed result (no recompute per mouse move)
    const vals = st.hidden || !st.result ? '' : st.result.lines.map((ln) => { const pt = valueAt(ln.data, t); return pt === undefined ? '' : `<span style="color:${pt.color || ln.color}">${st.def.pane === 'own' ? pt.value.toFixed(2) : fmtP(pt.value)}</span>`; }).join(' ');
    rows.push({ id: uid, name: st.def.short(st.params), val: vals, hidden: st.hidden });
  }
  const n = rows.length;
  $('#legend-toggle').hidden = !n; $('#legend-count').textContent = n;
  $('#legend-toggle use').setAttribute('href', state.legendCollapsed ? '#i-chevron-right' : '#i-chevron');
  el.hidden = state.legendCollapsed;
  el.innerHTML = rows.map((r) => `<div class="legend-row ${r.hidden ? 'hidden-study' : ''}" data-id="${r.id}"><span class="study-name">${r.name}</span><span class="study-btns"><button data-act="hide" title="감추기"><svg><use href="#${r.hidden ? 'i-eye-off' : 'i-eye'}"/></svg></button><button data-act="settings" title="설정"><svg><use href="#i-settings"/></svg></button><button data-act="remove" title="없애기"><svg><use href="#i-close"/></svg></button></span><span class="study-val">${r.val}</span></div>`).join('');
}
function valueAt(data, t) { let lo = 0, hi = data.length - 1; while (lo <= hi) { const m = (lo + hi) >> 1; if (data[m].time === t) return data[m]; if (data[m].time < t) lo = m + 1; else hi = m - 1; } return undefined; }
$('#legend-toggle').addEventListener('click', () => { state.legendCollapsed = !state.legendCollapsed; renderStudyLegends(); });
$('#study-legends').addEventListener('click', (e) => {
  const btn = e.target.closest('button'); if (!btn) return;
  const id = e.target.closest('.legend-row').dataset.id; const act = btn.dataset.act;
  if (id === 'vol') { if (act === 'remove') setVolume(false); else if (act === 'hide') setVolume(!state.volume); else openSettings(); return; }
  if (act === 'remove') removeStudy(id); else if (act === 'hide') toggleStudy(id); else openStudySettings(id);
});
$('#study-legends').addEventListener('dblclick', (e) => { const row = e.target.closest('.legend-row'); if (row && row.dataset.id !== 'vol') openStudySettings(row.dataset.id); });
function setVolume(on) { state.volume = on; volSeries.setData(on ? volData(studyBars()) : []); $('#set-volume').checked = on; renderStudyLegends(); renderObjects(); }

// ---------------------------------------------------------------- data flow
async function loadSymbol({ keepRange = false } = {}) {
  const { ex, info } = cur();
  if (!ex.supports(state.interval)) { const nv = ex.nearestInterval(state.interval); toast(`${ex.name}에는 ${intervalLabel()}봉이 없어 ${intervalLabel(nv)}봉으로 바꿨습니다`); state.interval = nv; buildMenus(); }
  $('#symbol-btn-label').textContent = info.symbol;
  $('#legend-symbol').textContent = info.name; $('#legend-logo').textContent = info.base[0]; $('#legend-logo').style.background = info.color;
  $('#legend-interval').textContent = intervalLabel(); $('#interval-label').textContent = intervalLabel(); $('#legend-exchange').textContent = ex.name;
  $('#sc-symbol').textContent = info.symbol; $('#sc-name').textContent = info.name; $('#sc-name').href = EXCHANGE_LINKS[ex.id]?.(info) || '#'; $('#sc-exchange').textContent = ex.id; $('#sc-type').textContent = info.type;
  $('#sc-logo').textContent = info.base[0]; $('#sc-logo').style.background = info.color; $('#sc-currency').textContent = info.quote; $('#tech-interval').textContent = intervalLabel();
  $('#book-title').textContent = `${info.symbol} · ${ex.name}`;
  document.title = `${info.symbol} ${intervalLabel()} · ${ex.name} · REA TradingView`;
  state.bid = state.ask = null; $('#bid-price').textContent = $('#ask-price').textContent = '—'; $('#spread').textContent = '—';
  state.book = { bids: [], asks: [] }; state.trades = []; renderBook(); renderTrades();

  exitReplay(true);
  state.noMoreHistory = false;
  const token = ++loadToken;
  let bars;
  try { bars = await loadHistory(state.symbol, state.interval, INITIAL_BARS); }
  catch (e) { toast(`${state.symbol} 시세를 불러오지 못했습니다: ${e.message}`, 'alert'); return false; }
  if (token !== loadToken) return false;
  if (!bars.length) { toast(`${state.symbol}: 데이터가 없습니다`, 'alert'); return false; }
  state.bars = bars;
  suppressHistory = true; drawing.load(LS.get(drawKey(), [])); suppressHistory = false; undoStack = []; redoStack = []; updateUndo();
  setAllData();
  state.rangeReady = false;
  const initialRange = { from: Math.max(0, bars.length - 150), to: bars.length + 6 };
  if (!keepRange) chart.timeScale().setVisibleLogicalRange(initialRange);
  requestAnimationFrame(() => { if (!keepRange && token === loadToken) chart.timeScale().setVisibleLogicalRange(initialRange); requestAnimationFrame(() => { state.rangeReady = true; }); });
  restoreAlertLines(); drawBotLine();
  connectStreams();
  refreshSymbolCard();
  renderWatchlist();
  return true;
}

async function loadMoreHistory() {
  if (!state.rangeReady || state.loadingMore || state.noMoreHistory || !state.bars.length || state.replay) return;
  state.loadingMore = true; const token = loadToken;
  try {
    const more = await loadHistory(state.symbol, state.interval, 500, state.bars[0].time * 1000 - 1);
    if (token !== loadToken) return;
    if (!more.length) state.noMoreHistory = true;
    else { const r = chart.timeScale().getVisibleLogicalRange(); state.bars = [...more, ...state.bars]; setAllData(); if (r) chart.timeScale().setVisibleLogicalRange({ from: r.from + more.length, to: r.to + more.length }); }
  } catch { state.noMoreHistory = true; }
  finally { state.loadingMore = false; }
}

// Periodic reconciliation with REST (catches missed socket frames / bar rolls).
async function reconcile() {
  if (state.replay || !state.bars.length || document.hidden) return;
  const token = loadToken;
  try { const last2 = await cur().ex.klines(cur().symbol, state.interval, { limit: 2 }); if (token !== loadToken) return; for (const b of last2) applyBar(b); }
  catch { /* ignore transient errors */ }
}
setInterval(reconcile, 20000);

// ---- streams ------------------------------------------------------------
function connectStreams() {
  for (const h of streams.values()) h.close(); streams.clear();
  const byEx = new Map();
  for (const id of allWatchIds()) { const { exchange, symbol } = parseId(id); if (!EXCHANGES[exchange]) continue; if (!byEx.has(exchange)) byEx.set(exchange, { tickers: [], chart: null }); byEx.get(exchange).tickers.push(symbol); }
  const c = cur(); if (byEx.has(c.exchange)) byEx.get(c.exchange).chart = { symbol: c.symbol, interval: state.interval };
  for (const [exId, spec] of byEx) {
    const ex = EXCHANGES[exId];
    streams.set(exId, ex.stream(spec, (e) => onEvent(exId, e), (st) => { state.status.set(exId, st); renderStatus(); }));
  }
  renderStatus();
}
function onEvent(exId, e) {
  const id = makeId(exId, e.symbol);
  if (e.type === 'ticker') { const prev = state.quotes.get(id); state.quotes.set(id, e.quote); updateWatchRow(id, e.quote, prev); if (id === state.symbol) updateSymbolCardQuote(e.quote); return; }
  if (id !== state.symbol || state.replay) return;
  const ex = EXCHANGES[exId];
  switch (e.type) {
    case 'kline': if (!ex.derivedKlines) applyBar(e.bar); break;
    case 'trade': pushTrade(e); if (ex.derivedKlines) applyTradeToBar(e); break;
    case 'bookTicker': state.bid = e.bid; state.ask = e.ask; $('#bid-price').textContent = fmtP(e.bid); $('#ask-price').textContent = fmtP(e.ask); $('#spread').textContent = fmtQ(e.ask - e.bid, e.ask); break;
    case 'book': state.book = { bids: e.bids, asks: e.asks }; renderBook(); break;
  }
}
function renderStatus() {
  const exId = cur().exchange; const st = state.status.get(exId) || 'connecting';
  const el = $('#data-status'); el.dataset.state = st;
  const label = { open: '실시간', polling: '실시간(폴링)', reconnecting: '다시 연결 중', error: '연결 오류', closed: '연결 끊김', connecting: '연결 중' }[st] || st;
  el.textContent = `${EXCHANGES[exId].name} · ${label}`;
  $('#market-status').title = `데이터: ${EXCHANGES[exId].name} ${label}`;
  $('#market-status').classList.toggle('stale', st !== 'open' && st !== 'polling');
}
$('#data-status').addEventListener('click', () => { connectStreams(); reconcile(); toast('시세를 다시 연결합니다'); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) reconcile(); });

// ---- order book & trades panel ----------------------------------------------
function pushTrade(t) { state.trades.unshift(t); if (state.trades.length > 40) state.trades.length = 40; renderTrades(); }
let bookRaf = 0;
function renderBook() {
  if (bookRaf) return; bookRaf = requestAnimationFrame(() => {
    bookRaf = 0; if ($('#panel-book').hidden) return;
    const { bids, asks } = state.book; const N = 12; const a = asks.slice(0, N).reverse(), b = bids.slice(0, N);
    const maxCum = Math.max(1, ...[a, b].map((side) => side.reduce((s, x) => s + x[1], 0)));
    const rows = (side, cls, reverse) => { let cum = 0; const list = reverse ? [...side].reverse() : side; const html = list.map(([p, q]) => { cum += q; return `<div class="ob-row ${cls}"><i style="width:${Math.min(100, cum / maxCum * 100)}%"></i><span>${fmtP(p)}</span><span>${fmtNum(q, 4)}</span><span>${fmtNum(cum, 4)}</span></div>`; }); return reverse ? html.reverse().join('') : html.join(''); };
    const mid = state.bid && state.ask ? fmtP((state.bid + state.ask) / 2) : (state.bars[state.bars.length - 1] ? fmtP(state.bars[state.bars.length - 1].close) : '—');
    $('#ob-asks').innerHTML = rows(a, 'ask', true); $('#ob-bids').innerHTML = rows(b, 'bid', false);
    $('#ob-mid').innerHTML = `<b>${mid}</b><small>${state.bid && state.ask ? '스프레드 ' + fmtQ(state.ask - state.bid, state.ask) : ''}</small>`;
  });
}
function renderTrades() {
  if ($('#panel-book').hidden) return;
  $('#trades-list').innerHTML = state.trades.map((t) => `<div class="tr-row ${t.side}"><span>${fmtP(t.price)}</span><span>${fmtNum(t.qty, 4)}</span><span>${new Date(t.time).toLocaleTimeString('en-GB')}</span></div>`).join('') || '<div class="list-empty">체결을 기다리는 중</div>';
}

// ---------------------------------------------------------------- watchlist
const collapsed = new Set(LS.get('rea-tv:wl-collapsed', []));
function saveWatchlist() { LS.set('rea-tv:watchlist', state.watchlist); }
function renderWatchlist() {
  const el = $('#wl-body'); let html = '';
  for (const g of state.watchlist) {
    const c = collapsed.has(g.group);
    html += `<div class="wl-section ${c ? 'collapsed' : ''}" data-group="${g.group}"><svg class="chev"><use href="#i-chevron"/></svg>${g.group}<span class="grow"></span><span class="muted">${g.ids.length}</span></div>`;
    if (!c) for (const id of g.ids) html += rowHtml(id, state.quotes.get(id));
  }
  el.innerHTML = html;
}
function rowHtml(id, q) {
  const info = symbolInfo(id); const cls = q ? (q.changePct >= 0 ? 'up' : 'down') : '';
  return `<div class="wl-row ${id === state.symbol ? 'active' : ''}" data-id="${id}" title="${id} · ${info.name}"><span class="c-sym"><span class="mini-logo" style="background:${info.color}">${info.base[0]}</span><span class="sym-text">${info.symbol}<small>${info.exchange}</small></span><button class="rm" data-rm="${id}" title="없애기"><svg><use href="#i-close"/></svg></button></span><span class="c-num last">${q ? fmtQ(q.last, q.last, info.quote) : '—'}</span><span class="c-num chg ${cls}">${q ? (q.change >= 0 ? '+' : '') + fmtQ(q.change, q.last, info.quote) : '—'}</span><span class="c-num pct ${cls}">${q ? fmtPct(q.changePct) : '—'}</span></div>`;
}
function updateWatchRow(id, q, prev) {
  const row = $(`.wl-row[data-id="${CSS.escape(id)}"]`); if (!row) return;
  const quote = symbolInfo(id).quote; const cls = q.changePct >= 0 ? 'up' : 'down';
  const last = row.querySelector('.last'); last.textContent = fmtQ(q.last, q.last, quote);
  if (prev && prev.last !== q.last) { last.classList.remove('flash-up', 'flash-down'); void last.offsetWidth; last.classList.add(q.last > prev.last ? 'flash-up' : 'flash-down'); }
  const chg = row.querySelector('.chg'); chg.textContent = (q.change >= 0 ? '+' : '') + fmtQ(q.change, q.last, quote); chg.className = `c-num chg ${cls}`;
  const pct = row.querySelector('.pct'); pct.textContent = fmtPct(q.changePct); pct.className = `c-num pct ${cls}`;
}
$('#wl-body').addEventListener('click', (e) => {
  const rm = e.target.closest('[data-rm]');
  if (rm) { e.stopPropagation(); for (const g of state.watchlist) g.ids = g.ids.filter((x) => x !== rm.dataset.rm); state.watchlist = state.watchlist.filter((g) => g.ids.length); saveWatchlist(); renderWatchlist(); connectStreams(); return; }
  const sec_ = e.target.closest('.wl-section'); if (sec_) { const g = sec_.dataset.group; collapsed.has(g) ? collapsed.delete(g) : collapsed.add(g); LS.set('rea-tv:wl-collapsed', [...collapsed]); renderWatchlist(); return; }
  const row = e.target.closest('.wl-row'); if (row) setSymbol(row.dataset.id);
});
function addToWatchlist(id) {
  if (allWatchIds().includes(id) && state.watchlist.some((g) => g.ids.includes(id))) { toast(`${id} is already in the watchlist`); return; }
  let g = state.watchlist.find((x) => x.group === 'My list'); if (!g) { g = { group: 'My list', ids: [] }; state.watchlist.push(g); }
  g.ids.push(id); saveWatchlist(); renderWatchlist(); connectStreams(); refreshQuotes(); toast(`${id} added to watchlist`);
}
async function refreshQuotes() {
  const byEx = new Map();
  for (const id of allWatchIds()) { const { exchange, symbol } = parseId(id); if (!byEx.has(exchange)) byEx.set(exchange, []); byEx.get(exchange).push(symbol); }
  await Promise.all([...byEx].map(async ([exId, syms]) => {
    const ex = EXCHANGES[exId]; if (!ex) return;
    try { for (const q of await ex.tickers(syms)) { const id = makeId(exId, q.symbol); const prev = state.quotes.get(id); state.quotes.set(id, q); updateWatchRow(id, q, prev); if (id === state.symbol) updateSymbolCardQuote(q); } }
    catch (e) { console.warn(`${exId} tickers failed`, e); }
  }));
  renderWatchlist();
}

// ---------------------------------------------------------------- symbol card
function updateSymbolCardQuote(q) {
  const { quote } = cur().info; const cls = q.changePct >= 0 ? 'up' : 'down';
  $('#sc-last').textContent = fmtQ(q.last, q.last, quote);
  const ch = $('#sc-change'); ch.textContent = `${q.change >= 0 ? '+' : ''}${fmtQ(q.change, q.last, quote)} ${fmtPct(q.changePct)}`; ch.className = `sc-change ${cls}`;
  $('#sc-vol').textContent = `${fmtNum(q.volume)} ${cur().info.base}`;
  $('#sc-range').textContent = `${fmtQ(q.low, q.last, quote)} – ${fmtQ(q.high, q.last, quote)}`;
  if (state.dailyBars.length > 30) { const avg = state.dailyBars.slice(-31, -1).reduce((a, b) => a + b.volume, 0) / 30; $('#sc-avgvol').textContent = fmtNum(avg); $('#sc-volbar-fill').style.width = `${Math.min(100, q.volume / avg * 100)}%`; }
}
async function refreshSymbolCard() {
  const token = loadToken;
  try { state.dailyBars = await loadHistory(state.symbol, '1d', 400); } catch { state.dailyBars = []; }
  if (token !== loadToken) return;
  const d = state.dailyBars; const n = d.length; if (!n) { $('#perf-grid').innerHTML = ''; return; }
  const last = d[n - 1].close; const perfAt = (back) => (n > back ? last / d[n - 1 - back].close - 1 : null);
  const yStart = Date.UTC(new Date().getUTCFullYear(), 0, 1) / 1000; const ytdIdx = d.findIndex((b) => b.time >= yStart);
  const items = [['1W', perfAt(7)], ['1M', perfAt(30)], ['3M', perfAt(90)], ['6M', perfAt(180)], ['YTD', ytdIdx > 0 ? last / d[ytdIdx - 1].close - 1 : null], ['1Y', perfAt(365)]];
  $('#perf-grid').innerHTML = items.map(([k, v]) => `<div class="perf-cell"><b class="${v === null ? '' : v >= 0 ? 'up' : 'down'}">${v === null ? '—' : fmtPct(v * 100)}</b><span>${k}</span></div>`).join('');
  updateTechnicals();
  const q = state.quotes.get(state.symbol); if (q) updateSymbolCardQuote(q);
}
function updateTechnicals() { const r = technicalRating(sourceBars()); $('#gauge-value').textContent = { 'Strong buy': '강한 바이', Buy: '바이', Neutral: '중립', Sell: '셀', 'Strong sell': '강한 셀' }[r.label]; $('#gauge-value').className = `gauge-value ${r.score > 0.1 ? 'up' : r.score < -0.1 ? 'down' : ''}`; $('#gauge-needle').style.left = `${50 + r.score * 50}%`; }
setInterval(() => { if (state.bars.length) updateTechnicals(); }, 15000);

// ---------------------------------------------------------------- alerts
function saveAlerts() { LS.set('rea-tv:alerts', state.alerts); renderAlerts(); }
function restoreAlertLines() {
  for (const [id, line] of alertLines) { try { mainSeries.removePriceLine(line); } catch { /* ignore */ } alertLines.delete(id); }
  for (const a of state.alerts) if (a.symbol === state.symbol && !a.triggered) addAlertLine(a);
}
function addAlertLine(a) { if (alertLines.has(a.id)) return; alertLines.set(a.id, mainSeries.createPriceLine({ price: a.price, color: '#ff9800', lineWidth: 1, lineStyle: 1, axisLabelVisible: true, title: '🔔' })); }
function checkAlerts(prevClose, close) {
  let changed = false;
  for (const a of state.alerts) {
    if (a.triggered || a.symbol !== state.symbol) continue;
    const up = prevClose < a.price && close >= a.price, down = prevClose > a.price && close <= a.price;
    const hit = a.cond === 'above' ? up : a.cond === 'below' ? down : (up || down);
    if (!hit) continue;
    a.triggered = Date.now(); changed = true;
    const msg = (a.msg || '{{ticker}} {{price}} 도달').replace('{{ticker}}', a.symbol).replace('{{price}}', fmtP(a.price));
    toast(msg, 'alert');
    if ('Notification' in window && Notification.permission === 'granted') new Notification('REA TradingView', { body: msg });
    const line = alertLines.get(a.id); if (line) { try { mainSeries.removePriceLine(line); } catch { /* ignore */ } alertLines.delete(a.id); }
  }
  if (changed) saveAlerts();
}
function renderAlerts() {
  const el = $('#alerts-list'); const active = state.alerts.filter((a) => !a.triggered);
  $('#alerts-badge').hidden = !active.length; $('#alerts-badge').textContent = active.length;
  if (!state.alerts.length) { el.innerHTML = '<div class="list-empty">아직 얼러트가 없습니다. 위쪽의 얼러트 버튼으로 만드세요.</div>'; return; }
  el.innerHTML = state.alerts.slice().reverse().map((a) => `<div class="list-item" data-id="${a.id}"><div><div class="ttl">${a.symbol} ${a.cond === 'above' ? '↑' : a.cond === 'below' ? '↓' : '⇅'} ${fmtQ(a.price, a.price, symbolInfo(a.symbol).quote)}</div><div class="sub">${a.triggered ? '울림 ' + new Date(a.triggered).toLocaleString() : '대기 중 · ' + (a.msg || '크로싱')}</div></div><span class="grow"></span><span class="tag ${a.triggered ? 'off' : 'on'}">${a.triggered ? '완료' : '대기'}</span><button data-del="${a.id}" title="삭제"><svg><use href="#i-trash"/></svg></button></div>`).join('');
}
$('#alerts-list').addEventListener('click', (e) => {
  const b = e.target.closest('[data-del]'); if (!b) return;
  const id = b.dataset.del; const line = alertLines.get(id); if (line) { try { mainSeries.removePriceLine(line); } catch { /* ignore */ } alertLines.delete(id); }
  state.alerts = state.alerts.filter((a) => a.id !== id); saveAlerts();
});
function openAlertModal(price) {
  const p = price ?? state.bars[state.bars.length - 1]?.close ?? 0;
  $('#alert-symbol').value = state.symbol; $('#alert-price').value = p.toFixed(precisionFor(p));
  openModal('modal-alert'); $('#alert-price').focus();
}
$('#alert-create').addEventListener('click', () => {
  const price = parseFloat($('#alert-price').value); if (!isFinite(price)) return;
  const a = { id: `a${Date.now().toString(36)}`, symbol: state.symbol, cond: $('#alert-cond').value, price, msg: $('#alert-msg').value.trim(), created: Date.now(), triggered: 0 };
  state.alerts.push(a); addAlertLine(a); saveAlerts(); closeModal(); toast(`${fmtP(price)}에 얼러트를 만들었습니다`);
  if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
});

// ---------------------------------------------------------------- object tree
function renderObjects() {
  const el = $('#objects-list'); const rows = [];
  rows.push(`<div class="list-item"><div><div class="ttl">${state.symbol} · ${CHART_TYPES.find((c) => c.id === state.chartType).name}</div><div class="sub">메인 시리즈</div></div></div>`);
  if (state.volume) rows.push(`<div class="list-item"><div><div class="ttl">볼륨</div><div class="sub">지표</div></div><span class="grow"></span><button data-obj="vol" data-act="remove" title="없애기"><svg><use href="#i-trash"/></svg></button></div>`);
  for (const [uid, st] of studies) rows.push(`<div class="list-item"><div><div class="ttl">${st.def.short(st.params)}</div><div class="sub">${st.def.name}${st.hidden ? ' · 숨김' : ''}</div></div><span class="grow"></span><button data-obj="${uid}" data-act="settings" title="설정"><svg><use href="#i-settings"/></svg></button><button data-obj="${uid}" data-act="hide" title="감추기/보기"><svg><use href="#${st.hidden ? 'i-eye-off' : 'i-eye'}"/></svg></button><button data-obj="${uid}" data-act="remove" title="없애기"><svg><use href="#i-trash"/></svg></button></div>`);
  for (const d of drawing.list()) rows.push(`<div class="list-item ${d.id === drawing.selectedId ? 'on' : ''}"><div><div class="ttl">${d.type === 'text' ? `텍스트 "${d.text}"` : { trendline: '추세선', hline: '수평선', vline: '수직선', rect: '사각형', fib: '피보나치 되돌림' }[d.type]}</div><div class="sub">${d.points.map((p) => fmtP(p.p)).join(' → ')}${d.hidden ? ' · 숨김' : ''}</div></div><span class="grow"></span><button data-draw="${d.id}" data-act="hide" title="감추기/보기"><svg><use href="#${d.hidden ? 'i-eye-off' : 'i-eye'}"/></svg></button><button data-draw="${d.id}" data-act="remove" title="없애기"><svg><use href="#i-trash"/></svg></button></div>`);
  el.innerHTML = rows.join('');
}
$('#objects-list').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.obj) { if (b.dataset.obj === 'vol') setVolume(false); else if (b.dataset.act === 'hide') toggleStudy(b.dataset.obj); else if (b.dataset.act === 'settings') openStudySettings(b.dataset.obj); else removeStudy(b.dataset.obj); }
  if (b.dataset.draw) { if (b.dataset.act === 'hide') drawing.toggleVisible(b.dataset.draw); else drawing.remove(b.dataset.draw); }
});

// ---------------------------------------------------------------- drawing tools wiring
$$('#left-toolbar .tool').forEach((b) => b.addEventListener('click', () => setTool(b.dataset.tool)));
function setTool(tool) { if (state.replay?.selecting) return; drawing.setTool(tool); }
$('#btn-magnet').addEventListener('click', (e) => { const on = e.currentTarget.getAttribute('aria-pressed') !== 'true'; e.currentTarget.setAttribute('aria-pressed', String(on)); drawing.setMagnet(on); });
$('#btn-lock').addEventListener('click', (e) => { const on = e.currentTarget.getAttribute('aria-pressed') !== 'true'; e.currentTarget.setAttribute('aria-pressed', String(on)); drawing.setLocked(on); toast(on ? '드로잉을 잠갔습니다' : '드로잉 잠금을 풀었습니다'); });
$('#btn-hide').addEventListener('click', (e) => { const on = e.currentTarget.getAttribute('aria-pressed') !== 'true'; e.currentTarget.setAttribute('aria-pressed', String(on)); drawing.setHidden(on); e.currentTarget.querySelector('use').setAttribute('href', on ? '#i-eye-off' : '#i-eye'); });
$('#btn-remove-all').addEventListener('click', () => { if (!drawing.list().length) { toast('지울 드로잉이 없습니다'); return; } if (confirm('이 차트의 드로잉을 모두 지울까요?')) drawing.clear(); });
$('#btn-zoom-in').addEventListener('click', () => { const r = chart.timeScale().getVisibleLogicalRange(); if (!r) return; const c = (r.from + r.to) / 2, half = (r.to - r.from) / 4; chart.timeScale().setVisibleLogicalRange({ from: c - half, to: c + half }); });
function showMeasure(m) {
  const el = $('#measure-tip'); if (!m) { el.hidden = true; return; }
  el.hidden = false; el.style.background = m.up ? 'var(--up)' : 'var(--down)';
  el.textContent = `${m.dp >= 0 ? '+' : ''}${fmtQ(m.dp, Math.abs(m.dp) || 1)} (${fmtPct(m.pct)})\n${m.nBars}봉 · ${fmtDur(m.dur)}\n볼륨 ${fmtNum(m.vol)}`;
  if (m.x !== null && m.y !== null) { el.style.left = `${Math.min(m.x + 12, $('#chart-wrap').clientWidth - 170)}px`; el.style.top = `${Math.max(8, m.y - 60)}px`; }
}
function updateUndo() { $('#btn-undo').disabled = !undoStack.length; $('#btn-redo').disabled = !redoStack.length; }
$('#btn-undo').addEventListener('click', () => { if (!undoStack.length) return; redoStack.push(drawing.list()); suppressHistory = true; drawing.load(undoStack.pop()); LS.set(drawKey(), drawing.list()); suppressHistory = false; updateUndo(); renderObjects(); });
$('#btn-redo').addEventListener('click', () => { if (!redoStack.length) return; undoStack.push(drawing.list()); suppressHistory = true; drawing.load(redoStack.pop()); LS.set(drawKey(), drawing.list()); suppressHistory = false; updateUndo(); renderObjects(); });

// ---------------------------------------------------------------- replay (REA: "Bar replay")
function onChartClick(param) {
  if (state.replay?.selecting && param.logical !== undefined && param.logical !== null) {
    const idx = Math.max(50, Math.min(state.bars.length - 2, Math.round(param.logical)));
    state.replay = { index: idx, selecting: false, timer: 0 };
    setAllData(); updateReplayPos(); $('#chart-wrap').style.cursor = ''; toast('Replay started — press play or step');
  }
}
function startReplay() {
  if (state.replay) { exitReplay(); return; }
  if (state.bars.length < 60) { toast('Not enough bars for replay'); return; }
  state.replay = { index: state.bars.length - 1, selecting: true, timer: 0 };
  $('#replay-bar').hidden = false; $('#btn-replay').classList.add('active'); $('#chart-wrap').style.cursor = 'col-resize'; $('#replay-pos').textContent = 'Click a bar to start from'; setTool('cursor');
}
function replayStep() {
  const r = state.replay; if (!r || r.selecting) return;
  if (r.index >= state.bars.length - 1) { stopReplayTimer(); toast('Replay reached the last bar'); return; }
  r.index++; updateLastBar(state.bars[r.index]); recomputeStudies(true); updateLegend(null); updateReplayPos();
}
function updateReplayPos() { const r = state.replay; if (!r) return; const b = state.bars[r.index]; $('#replay-pos').textContent = `${new Date(b.time * 1000).toISOString().slice(0, 16).replace('T', ' ')} · ${r.index + 1}/${state.bars.length}`; }
function stopReplayTimer() { if (state.replay?.timer) { clearInterval(state.replay.timer); state.replay.timer = 0; } $('#replay-play use').setAttribute('href', '#i-play'); }
function exitReplay(silent) {
  if (!state.replay) return;
  stopReplayTimer(); state.replay = null; $('#replay-bar').hidden = true; $('#btn-replay').classList.remove('active'); $('#chart-wrap').style.cursor = '';
  if (!silent) { setAllData(); reconcile(); toast('Replay exited'); }
}
$('#btn-replay').addEventListener('click', startReplay);
$('#replay-exit').addEventListener('click', () => exitReplay());
$('#replay-step').addEventListener('click', replayStep);
$('#replay-play').addEventListener('click', () => { const r = state.replay; if (!r || r.selecting) return; if (r.timer) { stopReplayTimer(); return; } r.timer = setInterval(replayStep, +$('#replay-speed').value); $('#replay-play use').setAttribute('href', '#i-pause'); });
$('#replay-speed').addEventListener('change', () => { const r = state.replay; if (r?.timer) { clearInterval(r.timer); r.timer = setInterval(replayStep, +$('#replay-speed').value); } });

// ---------------------------------------------------------------- menus & modals
function buildMenus() {
  const ex = cur().ex; const mi = $('#menu-interval'); let g = null; let html = '';
  for (const it of INTERVALS) { if (it.group !== g) { g = it.group; html += `<div class="mh">${g}</div>`; } const ok = ex.supports(it.id); html += `<button class="mi ${it.id === state.interval ? 'sel' : ''}" data-interval="${it.id}" ${ok ? '' : `disabled title="${ex.name}에 없는 주기"`}>${intervalLabel(it.id)}</button>`; }
  mi.innerHTML = html;
  $('#menu-charttype').innerHTML = CHART_TYPES.map((c) => `<button class="mi ${c.id === state.chartType ? 'sel' : ''}" data-ct="${c.id}">${c.name}</button>`).join('');
  markQuickInterval();
}
function toggleMenu(id) { const open = $(id).classList.contains('open'); closeMenus(); if (!open) $(id).classList.add('open'); }
function closeMenus() { $$('.menu.open').forEach((m) => m.classList.remove('open')); }
$('#btn-interval').addEventListener('click', (e) => { e.stopPropagation(); toggleMenu('#menu-interval'); });
$('#btn-charttype').addEventListener('click', (e) => { e.stopPropagation(); toggleMenu('#menu-charttype'); });
$('#menu-interval').addEventListener('click', (e) => { const b = e.target.closest('[data-interval]'); if (b && !b.disabled) setInterval_(b.dataset.interval); closeMenus(); });
$('#menu-charttype').addEventListener('click', (e) => { const b = e.target.closest('[data-ct]'); if (b) setChartType(b.dataset.ct); closeMenus(); });
document.addEventListener('click', closeMenus);
$('#legend-interval').addEventListener('click', (e) => { e.stopPropagation(); toggleMenu('#menu-interval'); });

function openModal(id) { $('#modal-backdrop').hidden = false; $$('.modal').forEach((m) => (m.hidden = m.id !== id)); }
function closeModal() { $('#modal-backdrop').hidden = true; }
$('#modal-backdrop').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeModal(); });
$$('.modal-close').forEach((b) => b.addEventListener('click', closeModal));

// Symbol search (REA: "Symbol Search" dialog) — real symbol lists per exchange.
let symbolSearchMode = 'switch', searchExchange = 'ALL', searchSeq = 0;
function openSymbolSearch(mode = 'switch', prefill = '') {
  symbolSearchMode = mode; openModal('modal-symbol');
  $('#modal-symbol .modal-head b').textContent = mode === 'add' ? '왓치리스트에 심볼 넣기' : '심볼 찾기';
  const inp = $('#symbol-search-input'); inp.value = prefill; renderExchangeChips(); renderSymbolList(prefill); inp.focus();
}
function renderExchangeChips() {
  const ids = ['ALL', ...Object.keys(EXCHANGES).filter((k) => k !== 'DEMO' && (state.reachable?.[k] !== null)), 'DEMO'];
  $('#symbol-exchanges').innerHTML = ids.map((k) => `<button class="chip ${k === searchExchange ? 'on' : ''}" data-ex="${k}">${k === 'ALL' ? 'All' : EXCHANGES[k].name}</button>`).join('');
}
$('#symbol-exchanges').addEventListener('click', (e) => { const c = e.target.closest('[data-ex]'); if (!c) return; searchExchange = c.dataset.ex; renderExchangeChips(); renderSymbolList($('#symbol-search-input').value); });
async function renderSymbolList(q) {
  const seq = ++searchSeq; const list = $('#symbol-search-list');
  q = q.trim().toUpperCase().replace(/\s+/g, '');
  const exIds = searchExchange === 'ALL' ? Object.keys(EXCHANGES).filter((k) => k !== 'DEMO' && state.reachable?.[k] !== null) : [searchExchange];
  if (!q && searchExchange === 'ALL') {
    // Popular / watchlist symbols first when the query is empty
    list.innerHTML = DEFAULT_WATCHLIST.flatMap((g) => g.ids).concat(state.watchlist.flatMap((g) => g.ids)).filter((v, i, a) => a.indexOf(v) === i).map((id) => rowFor(symbolInfo(id))).join('');
    return;
  }
  list.innerHTML = '<div class="list-empty">Loading symbols…</div>';
  const results = [];
  await Promise.all(exIds.map(async (exId) => {
    try { const syms = await EXCHANGES[exId].symbols(); for (const s of syms) { const hay = `${s.symbol} ${s.base} ${s.name} ${s.korean || ''}`.toUpperCase(); if (!q || hay.includes(q)) results.push({ ...symbolInfo(makeId(exId, s.symbol)), name: s.name, korean: s.korean, score: s.symbol.toUpperCase().startsWith(q) ? 0 : s.base.toUpperCase() === q ? 0 : s.base.toUpperCase().startsWith(q) ? 1 : 2 }); } }
    catch (e) { console.warn(`${exId} symbols failed`, e); }
  }));
  if (seq !== searchSeq) return;
  const QUOTE_RANK = { USDT: 0, KRW: 1, USD: 2, USDC: 3, BTC: 4, ETH: 5 };
  const qr = (x) => (x.quote in QUOTE_RANK ? QUOTE_RANK[x.quote] : 9);
  results.sort((a, b) => a.score - b.score || qr(a) - qr(b) || (q ? a.symbol.length - b.symbol.length : 0) || a.base.localeCompare(b.base) || a.symbol.localeCompare(b.symbol));
  let html = results.slice(0, 250).map(rowFor).join('');
  if (q && searchExchange !== 'ALL' && !results.some((r) => r.symbol === q)) html += rowFor({ ...symbolInfo(makeId(searchExchange, q)), name: 'Try this symbol', custom: true });
  list.innerHTML = html || '<div class="list-empty">No matches</div>';
}
function rowFor(i) { return `<div class="modal-row" data-id="${i.id}"><b>${i.symbol}</b><span class="desc">${i.name}${i.korean ? ` · ${i.korean}` : ''}</span><span class="tag ${i.custom ? '' : 'ex'}">${i.exchange}${i.perp ? ' · PERP' : ''}</span></div>`; }
let searchTimer = 0;
$('#symbol-search-input').addEventListener('input', (e) => { clearTimeout(searchTimer); searchTimer = setTimeout(() => renderSymbolList(e.target.value), 120); });
$('#symbol-search-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') { const first = $('#symbol-search-list .modal-row'); if (first) pickSymbol(first.dataset.id); } });
$('#symbol-search-list').addEventListener('click', (e) => { const r = e.target.closest('.modal-row'); if (r) pickSymbol(r.dataset.id); });
function pickSymbol(id) { closeModal(); if (symbolSearchMode === 'add') addToWatchlist(id); else setSymbol(id); }
$('#btn-symbol').addEventListener('click', () => openSymbolSearch('switch'));
$('#legend-symbol').addEventListener('click', () => openSymbolSearch('switch'));
$('#btn-quick').addEventListener('click', () => openSymbolSearch('switch'));
$('#btn-add-symbol').addEventListener('click', () => openSymbolSearch('add'));
$('#btn-compare').addEventListener('click', () => toast('심볼 비교는 아직 없습니다'));

// Indicators modal
function renderIndicatorList(q = '') {
  q = q.trim().toLowerCase();
  const count = (id) => [...studies.values()].filter((s) => s.def.id === id).length;
  const rows = [{ id: 'vol', name: '볼륨', pane: 'main' }, ...INDICATORS].filter((i) => !q || i.name.toLowerCase().includes(q) || i.id.includes(q));
  $('#indicator-list').innerHTML = rows.map((i) => { const n = i.id === 'vol' ? (state.volume ? 1 : 0) : count(i.id); return `<div class="modal-row ${n ? 'on' : ''}" data-ind="${i.id}"><b>${i.id === 'vol' ? 'Vol' : i.short(defaultParams(i)).split(' ')[0]}</b><span class="desc">${i.name}</span><span class="tag ${n ? 'on' : ''}">${n ? `추가됨${n > 1 ? ' ×' + n : ''}` : i.pane === 'own' ? '새 창' : '차트 위'}</span></div>`; }).join('');
}
$('#btn-indicators').addEventListener('click', () => { openModal('modal-indicators'); renderIndicatorList(); $('#indicator-search-input').value = ''; $('#indicator-search-input').focus(); });
$('#indicator-search-input').addEventListener('input', (e) => renderIndicatorList(e.target.value));
// Click adds an instance (the same study can be added several times, e.g. SMA 20 and SMA 200); volume toggles.
$('#indicator-list').addEventListener('click', (e) => { const r = e.target.closest('[data-ind]'); if (!r) return; const id = r.dataset.ind; if (id === 'vol') setVolume(!state.volume); else { const uid = addStudy(id); if (uid && indicatorById(id).params.length) toast(`${indicatorById(id).name} 추가됨. 설정은 왼쪽 위 범례에서 엽니다`); } renderIndicatorList($('#indicator-search-input').value); });
$('#menu-templates').innerHTML = TEMPLATES.map((t) => `<button class="mi" data-tpl="${t.id}">${t.name}</button>`).join('');
$('#btn-templates').addEventListener('click', (e) => { e.stopPropagation(); toggleMenu('#menu-templates'); });
$('#menu-templates').addEventListener('click', (e) => { const b = e.target.closest('[data-tpl]'); if (b) applyTemplate(TEMPLATES.find((t) => t.id === b.dataset.tpl)); closeMenus(); });
// Quick interval buttons (the Korean TradingView toolbar shows 1분 5분 15분 30분 1시 4시 날 주 달)
$('#quick-intervals').innerHTML = ['1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w', '1M'].map((iv) => `<button class="tb-btn qi" data-iv="${iv}">${intervalLabel(iv).replace(/^1(?=[날주달])/, '')}</button>`).join('');
$('#quick-intervals').addEventListener('click', (e) => { const b = e.target.closest('[data-iv]'); if (b) setInterval_(b.dataset.iv); });
function markQuickInterval() { $$('#quick-intervals .qi').forEach((b) => { b.classList.toggle('active', b.dataset.iv === state.interval); b.disabled = !cur().ex.supports(b.dataset.iv); }); }

// Alerts / settings / misc top buttons
$('#btn-alert').addEventListener('click', () => openAlertModal());
$('#btn-alert-add').addEventListener('click', () => openAlertModal());
$('#btn-settings').addEventListener('click', openSettings);
function openSettings() { $('#set-theme').value = state.theme; $('#set-tz').value = state.tz; $('#set-grid').checked = state.settings.grid; $('#set-volume').checked = state.volume; $('#set-up').value = state.settings.up; $('#set-down').value = state.settings.down; $('#set-priceline').checked = state.settings.priceLine; $('#set-wick').checked = state.settings.wick; openModal('modal-settings'); }
$('#set-theme').addEventListener('change', (e) => setTheme(e.target.value));
$('#set-tz').addEventListener('change', (e) => setTimezone(e.target.value));
$('#set-grid').addEventListener('change', (e) => { state.settings.grid = e.target.checked; chart.applyOptions(chartOptions()); });
$('#set-volume').addEventListener('change', (e) => setVolume(e.target.checked));
$('#set-priceline').addEventListener('change', (e) => { state.settings.priceLine = e.target.checked; mainSeries.applyOptions({ priceLineVisible: e.target.checked }); });
$('#set-wick').addEventListener('change', (e) => { state.settings.wick = e.target.checked; createMainSeries(); setAllData(); restoreAlertLines(); });
$('#set-up').addEventListener('input', (e) => { state.settings.up = e.target.value; createMainSeries(); setAllData(); restoreAlertLines(); });
$('#set-down').addEventListener('input', (e) => { state.settings.down = e.target.value; createMainSeries(); setAllData(); restoreAlertLines(); });

$('#btn-fullscreen').addEventListener('click', () => { if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen?.(); });
$('#btn-snapshot').addEventListener('click', () => { const c = chart.takeScreenshot(); const a = document.createElement('a'); a.download = `${cur().symbol}_${intervalLabel()}_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.png`; a.href = c.toDataURL('image/png'); a.click(); toast('스냅샷을 저장했습니다'); });
$('#btn-share').addEventListener('click', async () => { const url = `${location.origin}${location.pathname}?symbol=${encodeURIComponent(state.symbol)}&interval=${state.interval}`; try { await navigator.clipboard.writeText(url); toast('차트 링크를 복사했습니다'); } catch { toast(url); } });
$('#btn-save').addEventListener('click', () => { saveLayout(); toast('레이아웃을 저장했습니다'); });
$('#btn-layout').addEventListener('click', () => toast('차트 한 개 레이아웃만 있습니다'));
$('#btn-menu').addEventListener('click', () => toast('REA로 분석해 만든 자체 차트입니다'));
$('#btn-trade').addEventListener('click', () => { const b = $('.right-rail [data-panel="panel-bot"]'); if (b.getAttribute('aria-pressed') !== 'true') b.click(); });
$('#btn-buy').addEventListener('click', () => $('#btn-trade').click());
$('#btn-sell').addEventListener('click', () => $('#btn-trade').click());
$('#btn-watchlist-title').addEventListener('click', () => { if (confirm('왓치리스트를 기본값으로 되돌릴까요?')) { state.watchlist = DEFAULT_WATCHLIST.map((g) => ({ ...g, ids: [...g.ids] })); saveWatchlist(); renderWatchlist(); connectStreams(); refreshQuotes(); } });
$('#btn-advanced-view').addEventListener('click', () => toast('어드밴스트 뷰는 아직 없습니다'));
$('#btn-wl-settings').addEventListener('click', () => toast('심볼을 누르면 차트가 바뀌고 ×로 뺍니다'));
$('#btn-sc-flag').addEventListener('click', (e) => { e.currentTarget.classList.toggle('active'); if (e.currentTarget.classList.contains('active')) addToWatchlist(state.symbol); });
$$('.right-rail .soon').forEach((b) => b.addEventListener('click', () => toast(`${b.title} 기능은 아직 없습니다`)));
$('#btn-theme').addEventListener('click', () => setTheme(state.theme === 'light' ? 'dark' : 'light'));

// Right rail panels
$$('.right-rail .rail').forEach((b) => b.addEventListener('click', () => {
  const pressed = b.getAttribute('aria-pressed') === 'true';
  $$('.right-rail .rail').forEach((x) => x.setAttribute('aria-pressed', 'false'));
  $$('.right-panel .panel').forEach((p) => (p.hidden = true));
  if (pressed) { $('#right-panel').classList.add('collapsed'); return; }
  $('#right-panel').classList.remove('collapsed'); b.setAttribute('aria-pressed', 'true'); $(`#${b.dataset.panel}`).hidden = false;
  if (b.dataset.panel === 'panel-objects') renderObjects(); if (b.dataset.panel === 'panel-alerts') renderAlerts(); if (b.dataset.panel === 'panel-book') { renderBook(); renderTrades(); }
}));

// Bottom ranges / go to / timezone
$$('#ranges .range').forEach((b) => b.addEventListener('click', () => applyRange(b.dataset.range)));
async function applyRange(key) {
  const [iv0, n0] = RANGES[key]; const ex = cur().ex; const iv = ex.nearestInterval(iv0);
  let n = key === 'YTD' ? Math.ceil((Date.now() - Date.UTC(new Date().getUTCFullYear(), 0, 1)) / 86400000) + 1 : n0;
  n = Math.round(n * intervalById(iv0).sec / intervalById(iv).sec);
  $$('#ranges .range').forEach((b) => b.classList.toggle('active', b.dataset.range === key));
  if (state.interval !== iv) { state.interval = iv; buildMenus(); await loadSymbol({ keepRange: true }); }
  if (state.bars.length < n && !state.noMoreHistory) { try { const more = await loadHistory(state.symbol, state.interval, n - state.bars.length, state.bars[0].time * 1000 - 1); if (more.length) { state.bars = [...more, ...state.bars]; setAllData(); } } catch { /* ignore */ } }
  const len = state.bars.length; chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, len - n), to: len + 3 });
}
$('#btn-goto').addEventListener('click', () => { const d = $('#goto-date'); d.hidden = !d.hidden; if (!d.hidden) d.showPicker?.(); });
$('#goto-date').addEventListener('change', async (e) => {
  const t = Date.parse(e.target.value + 'T00:00:00Z') / 1000; if (!isFinite(t)) return;
  let guard = 0; while (state.bars.length && state.bars[0].time > t && !state.noMoreHistory && guard++ < 6) await loadMoreHistory();
  const idx = state.bars.findIndex((b) => b.time >= t); if (idx < 0) { toast('마지막 봉보다 뒤의 날짜입니다'); return; }
  chart.timeScale().setVisibleLogicalRange({ from: idx - 60, to: idx + 60 }); e.target.hidden = true;
});
$('#btn-timezone').addEventListener('click', () => setTimezone(state.tz === 'utc' ? 'local' : 'utc'));
function setTimezone(tz) { if (tz === state.tz) return; const before = tzShift(); state.tz = tz; const after = tzShift(); drawing.shiftTimes(after - before); setAllData(); restoreAlertLines(); toast(`타임존: ${tz === 'utc' ? 'UTC' : Intl.DateTimeFormat().resolvedOptions().timeZone}`); }
setInterval(() => {
  const now = new Date();
  $('#clock').textContent = state.tz === 'utc' ? now.toISOString().slice(11, 19) + ' UTC' : `${now.toTimeString().slice(0, 8)} UTC${tzShift() < 0 ? '-' : '+'}${Math.abs(tzShift()) / 3600}`;
  const last = sourceBars()[sourceBars().length - 1];
  if (last && !state.replay) $('#countdown').textContent = fmtDur(last.time + sec() - Math.floor(Date.now() / 1000));
}, 1000);

// ---------------------------------------------------------------- state transitions
async function setSymbol(id) {
  if (id === state.symbol) return;
  const prev = state.symbol; state.symbol = id;
  const ok = await loadSymbol();
  if (!ok) { state.symbol = prev; buildMenus(); await loadSymbol(); return; }
  buildMenus(); refreshQuotes();
}
async function setInterval_(iv) { if (iv === state.interval) return; state.interval = iv; buildMenus(); $$('#ranges .range').forEach((b) => b.classList.remove('active')); await loadSymbol(); }
function setChartType(ct) { state.chartType = ct; buildMenus(); createMainSeries(); setAllData(); restoreAlertLines(); renderObjects(); }
function setTheme(theme) {
  state.theme = theme; document.body.dataset.theme = theme; $('#btn-theme use').setAttribute('href', theme === 'light' ? '#i-moon' : '#i-sun');
  chart.applyOptions(chartOptions()); drawing.setTheme(themeVars()); updateWatermark();
  if (['line', 'area'].includes(state.chartType)) { createMainSeries(); setAllData(); restoreAlertLines(); }
}
function saveLayout() { LS.set('rea-tv:layout', { symbol: state.symbol, interval: state.interval, chartType: state.chartType, theme: state.theme, tz: state.tz, indicators: [...studies.values()].map((s) => ({ id: s.def.id, params: s.params })), volume: state.volume, settings: state.settings, legendCollapsed: state.legendCollapsed }); }
window.addEventListener('beforeunload', saveLayout);

// Keyboard shortcuts
document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, select, textarea')) { if (e.key === 'Escape') closeModal(); return; }
  if (e.key === 'Escape') { closeModal(); closeMenus(); drawing.cancel(); if (state.replay?.selecting) exitReplay(true); }
  else if (e.key === 'Delete' || e.key === 'Backspace') drawing.deleteSelected();
  else if (e.altKey && e.key.toLowerCase() === 't') setTool('trendline');
  else if (e.altKey && e.key.toLowerCase() === 'h') setTool('hline');
  else if (e.altKey && e.key.toLowerCase() === 'v') setTool('vline');
  else if (e.altKey && e.key.toLowerCase() === 'a') openAlertModal();
  else if (e.altKey && e.key.toLowerCase() === 'r') { chart.timeScale().resetTimeScale(); chart.timeScale().scrollToRealTime(); }
  else if (e.ctrlKey && e.key.toLowerCase() === 'z') { e.preventDefault(); (e.shiftKey ? $('#btn-redo') : $('#btn-undo')).click(); }
  else if (e.ctrlKey && e.key.toLowerCase() === 'k') { e.preventDefault(); openSymbolSearch(); }
  else if (/^[a-z]$/i.test(e.key) && !e.ctrlKey && !e.altKey && !e.metaKey) openSymbolSearch('switch', e.key.toUpperCase());
});

// ---------------------------------------------------------------- boot
(async function boot() {
  const url = new URLSearchParams(location.search);
  if (url.get('symbol')) state.symbol = migrateId(url.get('symbol').toUpperCase());
  if (url.get('interval') && INTERVALS.some((i) => i.id === url.get('interval'))) state.interval = url.get('interval');
  // 예전 기본값(테더 시세)으로 저장된 화면을 트레이딩뷰와 같은 달러 시세로 한 번 옮긴다.
  if (!LS.get('rea-tv:usd', false)) {
    LS.set('rea-tv:usd', true);
    if (state.symbol === 'BYBIT:BTCUSDT' && !url.get('symbol')) state.symbol = 'INDEX:BTCUSD';
    if (!state.watchlist.some((g) => g.ids.includes('INDEX:BTCUSD'))) { state.watchlist.unshift({ group: '트레이딩뷰 기준', ids: ['INDEX:BTCUSD'] }); saveWatchlist(); renderWatchlist(); }
  }
  document.body.dataset.theme = state.theme; $('#btn-theme use').setAttribute('href', state.theme === 'light' ? '#i-moon' : '#i-sun');
  createChart(); buildMenus(); renderAlerts(); renderWatchlist(); renderStatus();
  // Reachability probe runs in parallel with the first load; unreachable exchanges are hidden from search.
  probeExchanges().then((r) => { state.reachable = r; const down = Object.entries(r).filter(([, v]) => v === null).map(([k]) => k); if (down.length) console.warn('Unreachable exchanges:', down); if (Object.values(r).every((v) => v === null)) toast('연결되는 거래소가 없습니다. 인터넷 연결을 확인하세요', 'alert'); });
  let ok = await loadSymbol();
  if (!ok && state.symbol !== 'BINANCE:BTCUSDT') { state.symbol = 'BINANCE:BTCUSDT'; ok = await loadSymbol(); }
  if (!ok) { state.symbol = 'DEMO:BTCUSDT'; await loadSymbol(); }
  buildMenus();
  if (saved.indicators === undefined) applyTemplate(TEMPLATES[0]); // 첫 실행: 내 차트
  else for (const s of state.indicators) addStudy(s.id, s.params);
  if (!state.volume) setVolume(false);
  refreshQuotes(); setInterval(refreshQuotes, 60000);
  renderObjects(); initAi({ toast, refresh: refreshBot }); initBot({ onUpdate: (s) => { onBotUpdate(s); renderAi(s); }, toast });
  window.reaTV = { state, chart, get mainSeries() { return mainSeries; }, drawing, studies, streams, EXCHANGES, setSymbol, setInterval: setInterval_, setChartType, addStudy, removeStudy, applyTemplate, TEMPLATES, reconcile };
})();
