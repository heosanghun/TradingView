// ------------------------------------------------------------------
// Data layer — multi-exchange, browser-only (every endpoint below allows CORS).
//
// REA evidence (evidence/websocket-frames.txt) shows TradingView's feed:
//   chart_create_session → resolve_symbol → create_series(300 bars) →
//   "du" bar updates [t,o,h,l,c,v] and "qsd" quotes (lp/ch/chp/bid/ask/volume).
// Each adapter here produces the same normalized events from a real exchange:
//   { type:'kline', bar }            live bar (or derived from trades)
//   { type:'trade', price, qty, side, time }
//   { type:'book', bids:[[p,q]], asks:[[p,q]] }
//   { type:'bookTicker', bid, ask }
//   { type:'ticker', quote }         last / change / volume (watchlist)
// Symbol ids follow TradingView's "EXCHANGE:SYMBOL" (e.g. BINANCE:BTCUSDT,
// BINANCE:BTCUSDT.P for perpetuals, UPBIT:KRW-BTC, OKX:BTC-USDT, COINBASE:BTC-USD).
// ------------------------------------------------------------------

export const INTERVALS = [
  { id: '1m', label: '1m', sec: 60, group: '분' },
  { id: '3m', label: '3m', sec: 180, group: '분' },
  { id: '5m', label: '5m', sec: 300, group: '분' },
  { id: '15m', label: '15m', sec: 900, group: '분' },
  { id: '30m', label: '30m', sec: 1800, group: '분' },
  { id: '1h', label: '1h', sec: 3600, group: '시간' },
  { id: '2h', label: '2h', sec: 7200, group: '시간' },
  { id: '4h', label: '4h', sec: 14400, group: '시간' },
  { id: '6h', label: '6h', sec: 21600, group: '시간' },
  { id: '12h', label: '12h', sec: 43200, group: '시간' },
  { id: '1d', label: 'D', sec: 86400, group: '날' },
  { id: '3d', label: '3D', sec: 259200, group: '날' },
  { id: '1w', label: 'W', sec: 604800, group: '날' },
  { id: '1M', label: 'M', sec: 2592000, group: '날' },
];
export const intervalById = (id) => INTERVALS.find((i) => i.id === id) || INTERVALS[10];

const QUOTES = ['USDT', 'USDC', 'FDUSD', 'BUSD', 'TUSD', 'USD', 'KRW', 'EUR', 'GBP', 'JPY', 'TRY', 'BRL', 'BTC', 'ETH', 'BNB', 'SOL', 'XRP', 'DOGE', 'TRX'];
const COIN_NAMES = { BTC: 'Bitcoin', ETH: 'Ethereum', BNB: 'BNB', SOL: 'Solana', XRP: 'XRP', ADA: 'Cardano', DOGE: 'Dogecoin', AVAX: 'Avalanche', DOT: 'Polkadot', LINK: 'Chainlink', TRX: 'TRON', LTC: 'Litecoin', UNI: 'Uniswap', AAVE: 'Aave', ATOM: 'Cosmos', SHIB: 'Shiba Inu', PEPE: 'Pepe', SUI: 'Sui', TON: 'Toncoin', NEAR: 'NEAR', APT: 'Aptos', ARB: 'Arbitrum', OP: 'Optimism', XLM: 'Stellar', HBAR: 'Hedera', BCH: 'Bitcoin Cash', ETC: 'Ethereum Classic', FIL: 'Filecoin', POL: 'Polygon', INJ: 'Injective', SEI: 'Sei', WLD: 'Worldcoin', TAO: 'Bittensor', RENDER: 'Render', ENA: 'Ethena', ONDO: 'Ondo', WIF: 'dogwifhat', BONK: 'Bonk', KAIA: 'Kaia', USDT: 'TetherUS', USDC: 'USD Coin', KRW: 'Korean Won', USD: 'U.S. Dollar' };
const COIN_COLORS = { BTC: '#f7931a', ETH: '#627eea', BNB: '#f3ba2f', SOL: '#9945ff', XRP: '#23292f', ADA: '#0033ad', DOGE: '#c2a633', AVAX: '#e84142', DOT: '#e6007a', LINK: '#2a5ada', TRX: '#ef0027', LTC: '#bfbbbb', UNI: '#ff007a', AAVE: '#b6509e', ATOM: '#2e3148', SHIB: '#ffa409', PEPE: '#3d8130', SUI: '#4da2ff', TON: '#0098ea', XLM: '#0f0f0f', BCH: '#8dc351', ETC: '#328332', POL: '#8247e5' };
const hue = (s) => { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0; return `hsl(${h % 360} 45% 45%)`; };
export const coinColor = (base) => COIN_COLORS[base] || hue(base);
export const coinName = (c) => COIN_NAMES[c] || c;

function splitPair(sym, style = 'suffix') {
  if (sym.includes('-')) { const [a, b] = sym.split('-'); return style === 'prefix' ? { base: b, quote: a } : { base: a, quote: b }; }
  const q = QUOTES.find((x) => sym.endsWith(x) && sym.length > x.length);
  return q ? { base: sym.slice(0, -q.length), quote: q } : { base: sym, quote: '' };
}
export function parseId(id) {
  const i = id.indexOf(':');
  if (i < 0) return { exchange: 'BINANCE', symbol: id };
  return { exchange: id.slice(0, i).toUpperCase(), symbol: id.slice(i + 1) };
}
export const makeId = (exchange, symbol) => `${exchange}:${symbol}`;

// ---- generic helpers ----------------------------------------------------
async function getJSON(url, timeout = 10000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeout) });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url.split('?')[0].split('/').slice(-2).join('/')}`);
  return r.json();
}
const bar = (t, o, h, l, c, v) => ({ time: t, open: +o, high: +h, low: +l, close: +c, volume: +v });
const LS = { get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } }, set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } } };

// Reconnecting WebSocket. Handles text and Blob frames. Returns {send, close}.
function openSocket(url, { onOpen, onMessage, onStatus, ping, pingInterval = 20000 }) {
  let ws = null, closed = false, retry = 0, timer = 0;
  const open = () => {
    if (closed) return;
    try { ws = new WebSocket(url); } catch (e) { onStatus?.('error', e); schedule(); return; }
    ws.onopen = () => { retry = 0; onStatus?.('open'); onOpen?.(api); if (ping) timer = setInterval(() => { try { ws.send(typeof ping === 'function' ? ping() : ping); } catch { /* ignore */ } }, pingInterval); };
    ws.onmessage = async (ev) => {
      let text = ev.data;
      if (text instanceof Blob) text = await text.text();
      else if (text instanceof ArrayBuffer) text = new TextDecoder().decode(text);
      if (typeof text !== 'string' || !text.length) return;
      if (text[0] !== '{' && text[0] !== '[') return; // pong / plain text
      try { onMessage(JSON.parse(text)); } catch { /* ignore malformed */ }
    };
    ws.onerror = () => onStatus?.('error');
    ws.onclose = () => { clearInterval(timer); if (!closed) { onStatus?.('reconnecting'); schedule(); } };
  };
  const schedule = () => setTimeout(open, Math.min(30000, 1000 * 2 ** retry++));
  const api = {
    send(obj) { if (ws && ws.readyState === 1) ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj)); },
    close() { closed = true; clearInterval(timer); try { ws?.close(); } catch { /* ignore */ } onStatus?.('closed'); },
  };
  open();
  return api;
}

// Polling fallback stream for exchanges whose socket is unavailable.
function pollingStream(adapter, spec, onEvent, onStatus, everyMs = 2500) {
  let stopped = false; onStatus?.('polling');
  const tick = async () => {
    if (stopped) return;
    try {
      const syms = [...new Set([...(spec.tickers || []), spec.chart?.symbol].filter(Boolean))];
      const qs = await adapter.tickers(syms);
      for (const q of qs) onEvent({ type: 'ticker', symbol: q.symbol, quote: q });
      if (spec.chart) { const b = await adapter.klines(spec.chart.symbol, spec.chart.interval, { limit: 2 }); for (const x of b) onEvent({ type: 'kline', symbol: spec.chart.symbol, bar: x }); }
    } catch (e) { onStatus?.('error', e); }
    if (!stopped) setTimeout(tick, everyMs);
  };
  tick();
  return { close() { stopped = true; onStatus?.('closed'); } };
}

// ---- base adapter -------------------------------------------------------
class Exchange {
  constructor(id, name, { quoteStyle = 'suffix', country = 'Global' } = {}) { this.id = id; this.name = name; this.quoteStyle = quoteStyle; this.country = country; this._symbols = null; }
  supports(interval) { return interval in this.intervals; }
  nearestInterval(interval) { if (this.supports(interval)) return interval; const sec = intervalById(interval).sec; return Object.keys(this.intervals).map(intervalById).sort((a, b) => Math.abs(a.sec - sec) - Math.abs(b.sec - sec))[0].id; }
  info(symbol) {
    const known = this._symbols?.find((s) => s.symbol === symbol);
    const { base, quote } = known || splitPair(symbol.replace(/\.P$/, ''), this.quoteStyle); const perp = symbol.endsWith('.P');
    return { id: makeId(this.id, symbol), exchange: this.id, symbol, base, quote, perp, name: known?.name || `${coinName(base)} / ${coinName(quote)}${perp ? ' Perpetual' : ''}`, color: coinColor(base), type: perp ? 'Perpetual · Crypto' : 'Spot · Crypto' };
  }
  async symbols() {
    if (this._symbols) return this._symbols;
    const cached = LS.get(`rea-tv:symbols:${this.id}`, null);
    if (cached && Date.now() - cached.t < 86400000) return (this._symbols = cached.list);
    const list = await this._fetchSymbols();
    LS.set(`rea-tv:symbols:${this.id}`, { t: Date.now(), list });
    return (this._symbols = list);
  }
  // Default: no exchange-specific detail
  async _fetchSymbols() { return []; }
  stream(spec, onEvent, onStatus) { return pollingStream(this, spec, onEvent, onStatus); }
}

// ---- Binance spot & USDⓈ-M futures ---------------------------------------
const BINANCE_IV = Object.fromEntries(INTERVALS.map((i) => [i.id, i.id]));
class Binance extends Exchange {
  constructor() { super('BINANCE', 'Binance'); this.intervals = BINANCE_IV; this.spot = { rest: 'https://api.binance.com/api/v3', ws: 'wss://stream.binance.com:9443/stream?streams=' }; this.fut = { rest: 'https://fapi.binance.com/fapi/v1', ws: 'wss://fstream.binance.com/stream?streams=' }; }
  _venue(symbol) { return symbol.endsWith('.P') ? this.fut : this.spot; }
  _raw(symbol) { return symbol.replace(/\.P$/, ''); }
  async _fetchSymbols() {
    const [spot, fut] = await Promise.all([getJSON(`${this.spot.rest}/ticker/price`).catch(() => []), getJSON(`${this.fut.rest}/ticker/price`).catch(() => [])]);
    const mk = (s, perp) => { const sym = perp ? `${s.symbol}.P` : s.symbol; const i = this.info(sym); return { symbol: sym, base: i.base, quote: i.quote, name: i.name }; };
    return [...spot.filter((s) => /USDT$|USDC$|FDUSD$|BTC$|ETH$|BNB$|EUR$|TRY$/.test(s.symbol)).map((s) => mk(s, false)), ...fut.filter((s) => /USDT$|USDC$/.test(s.symbol)).map((s) => mk(s, true))];
  }
  async klines(symbol, interval, { limit = 1000, endTime } = {}) {
    const v = this._venue(symbol);
    const u = new URL(`${v.rest}/klines`); u.searchParams.set('symbol', this._raw(symbol)); u.searchParams.set('interval', this.intervals[interval]); u.searchParams.set('limit', String(Math.min(limit, 1000))); if (endTime) u.searchParams.set('endTime', String(endTime));
    return (await getJSON(u)).map((k) => bar(Math.floor(k[0] / 1000), k[1], k[2], k[3], k[4], k[5]));
  }
  async tickers(symbols) {
    const spot = symbols.filter((s) => !s.endsWith('.P')), fut = symbols.filter((s) => s.endsWith('.P'));
    const out = [];
    if (spot.length) { const u = new URL(`${this.spot.rest}/ticker/24hr`); u.searchParams.set('symbols', JSON.stringify(spot)); try { out.push(...(await getJSON(u)).map((t) => this._q(t.symbol, t))); } catch { for (const s of spot) try { out.push(this._q(s, await getJSON(`${this.spot.rest}/ticker/24hr?symbol=${s}`))); } catch { /* skip */ } } }
    if (fut.length) { const all = await getJSON(`${this.fut.rest}/ticker/24hr`); const want = new Set(fut.map(this._raw)); out.push(...all.filter((t) => want.has(t.symbol)).map((t) => this._q(`${t.symbol}.P`, t))); }
    return out;
  }
  _q(symbol, t) { return { symbol, last: +t.lastPrice, change: +t.priceChange, changePct: +t.priceChangePercent, volume: +t.volume, quoteVolume: +t.quoteVolume, high: +t.highPrice, low: +t.lowPrice, open: +t.openPrice }; }
  stream(spec, onEvent, onStatus) {
    // One socket per venue (spot / futures).
    const handles = [];
    for (const venue of [this.spot, this.fut]) {
      const isFut = venue === this.fut;
      const tick = (spec.tickers || []).filter((s) => s.endsWith('.P') === isFut);
      const chart = spec.chart && spec.chart.symbol.endsWith('.P') === isFut ? spec.chart : null;
      if (!tick.length && !chart) continue;
      const names = tick.map((s) => `${this._raw(s).toLowerCase()}@miniTicker`);
      if (chart) { const s = this._raw(chart.symbol).toLowerCase(); names.push(`${s}@kline_${this.intervals[chart.interval]}`, `${s}@aggTrade`, `${s}@bookTicker`, `${s}@depth20@100ms`); }
      const sym = (raw) => (isFut ? `${raw}.P` : raw);
      handles.push(openSocket(venue.ws + [...new Set(names)].join('/'), {
        onStatus,
        onMessage: (m) => {
          const d = m.data; if (!d) return;
          const kind = (m.stream.split('@')[1] || '').toLowerCase();
          if (kind.startsWith('kline')) onEvent({ type: 'kline', symbol: sym(d.k.s), bar: bar(Math.floor(d.k.t / 1000), d.k.o, d.k.h, d.k.l, d.k.c, d.k.v) });
          else if (kind === 'aggtrade') onEvent({ type: 'trade', symbol: sym(d.s), price: +d.p, qty: +d.q, side: d.m ? 'sell' : 'buy', time: d.T });
          else if (kind === 'bookticker') onEvent({ type: 'bookTicker', symbol: sym(d.s), bid: +d.b, ask: +d.a, bidQty: +d.B, askQty: +d.A });
          else if (kind.startsWith('depth')) onEvent({ type: 'book', symbol: chart ? chart.symbol : '', bids: (d.bids || d.b || []).map(([p, q]) => [+p, +q]), asks: (d.asks || d.a || []).map(([p, q]) => [+p, +q]) });
          else if (kind === 'miniticker') onEvent({ type: 'ticker', symbol: sym(d.s), quote: { symbol: sym(d.s), last: +d.c, change: +d.c - +d.o, changePct: (+d.c / +d.o - 1) * 100, volume: +d.v, quoteVolume: +d.q, high: +d.h, low: +d.l, open: +d.o } });
        },
      }));
    }
    return { close() { handles.forEach((h) => h.close()); } };
  }
}

// ---- Bybit spot ----------------------------------------------------------
class Bybit extends Exchange {
  constructor() { super('BYBIT', 'Bybit'); this.rest = 'https://api.bybit.com/v5/market'; this.ws = 'wss://stream.bybit.com/v5/public/spot'; this.intervals = { '1m': '1', '3m': '3', '5m': '5', '15m': '15', '30m': '30', '1h': '60', '2h': '120', '4h': '240', '6h': '360', '12h': '720', '1d': 'D', '1w': 'W', '1M': 'M' }; }
  async _fetchSymbols() { const r = await getJSON(`${this.rest}/instruments-info?category=spot&limit=1000`); return r.result.list.filter((s) => s.status === 'Trading').map((s) => ({ symbol: s.symbol, base: s.baseCoin, quote: s.quoteCoin, name: `${coinName(s.baseCoin)} / ${coinName(s.quoteCoin)}` })); }
  async klines(symbol, interval, { limit = 1000, endTime } = {}) {
    const u = new URL(`${this.rest}/kline`); u.searchParams.set('category', 'spot'); u.searchParams.set('symbol', symbol); u.searchParams.set('interval', this.intervals[interval]); u.searchParams.set('limit', String(Math.min(limit, 1000))); if (endTime) u.searchParams.set('end', String(endTime));
    const r = await getJSON(u); if (r.retCode !== 0) throw new Error(r.retMsg);
    return r.result.list.map((k) => bar(Math.floor(+k[0] / 1000), k[1], k[2], k[3], k[4], k[5])).reverse();
  }
  _q(t) { const last = +t.lastPrice, open = +t.prevPrice24h; return { symbol: t.symbol, last, change: last - open, changePct: open ? (last / open - 1) * 100 : 0, volume: +t.volume24h, quoteVolume: +t.turnover24h, high: +t.highPrice24h, low: +t.lowPrice24h, open }; }
  async tickers(symbols) { const r = await getJSON(`${this.rest}/tickers?category=spot`); const want = new Set(symbols); return r.result.list.filter((t) => want.has(t.symbol)).map((t) => this._q(t)); }
  stream(spec, onEvent, onStatus) {
    const args = (spec.tickers || []).map((s) => `tickers.${s}`);
    if (spec.chart) { const s = spec.chart.symbol; args.push(`kline.${this.intervals[spec.chart.interval]}.${s}`, `publicTrade.${s}`, `orderbook.50.${s}`); if (!args.includes(`tickers.${s}`)) args.push(`tickers.${s}`); }
    const book = { bids: new Map(), asks: new Map() };
    return openSocket(this.ws, {
      onStatus, ping: '{"op":"ping"}',
      onOpen: (ws) => { for (let i = 0; i < args.length; i += 10) ws.send({ op: 'subscribe', args: args.slice(i, i + 10) }); },
      onMessage: (m) => {
        if (!m.topic) return; const [ch, a, b] = m.topic.split('.');
        if (ch === 'kline') for (const k of m.data) onEvent({ type: 'kline', symbol: b, bar: bar(Math.floor(+k.start / 1000), k.open, k.high, k.low, k.close, k.volume) });
        else if (ch === 'publicTrade') for (const t of m.data) onEvent({ type: 'trade', symbol: a, price: +t.p, qty: +t.v, side: t.S === 'Buy' ? 'buy' : 'sell', time: +t.T });
        else if (ch === 'orderbook') {
          const d = m.data; if (m.type === 'snapshot') { book.bids.clear(); book.asks.clear(); }
          for (const [p, q] of d.b || []) (+q === 0 ? book.bids.delete(p) : book.bids.set(p, +q)); for (const [p, q] of d.a || []) (+q === 0 ? book.asks.delete(p) : book.asks.set(p, +q));
          const bids = [...book.bids].map(([p, q]) => [+p, q]).sort((x, y) => y[0] - x[0]).slice(0, 20), asks = [...book.asks].map(([p, q]) => [+p, q]).sort((x, y) => x[0] - y[0]).slice(0, 20);
          onEvent({ type: 'book', symbol: d.s, bids, asks }); if (bids[0] && asks[0]) onEvent({ type: 'bookTicker', symbol: d.s, bid: bids[0][0], ask: asks[0][0], bidQty: bids[0][1], askQty: asks[0][1] });
        } else if (ch === 'tickers') { const t = m.data; if (t.lastPrice) onEvent({ type: 'ticker', symbol: t.symbol, quote: this._q(t) }); }
      },
    });
  }
}

// ---- OKX spot ------------------------------------------------------------
class OKX extends Exchange {
  constructor() { super('OKX', 'OKX', { quoteStyle: 'dash' }); this.rest = 'https://www.okx.com/api/v5'; this.wsPublic = 'wss://ws.okx.com:8443/ws/v5/public'; this.wsBusiness = 'wss://ws.okx.com:8443/ws/v5/business'; this.intervals = { '1m': '1m', '3m': '3m', '5m': '5m', '15m': '15m', '30m': '30m', '1h': '1H', '2h': '2H', '4h': '4H', '6h': '6Hutc', '12h': '12Hutc', '1d': '1Dutc', '3d': '3Dutc', '1w': '1Wutc', '1M': '1Mutc' }; }
  async _fetchSymbols() { const r = await getJSON(`${this.rest}/public/instruments?instType=SPOT`); return r.data.filter((s) => s.state === 'live').map((s) => ({ symbol: s.instId, base: s.baseCcy, quote: s.quoteCcy, name: `${coinName(s.baseCcy)} / ${coinName(s.quoteCcy)}` })); }
  async klines(symbol, interval, { limit = 300, endTime } = {}) {
    const q = `instId=${symbol}&bar=${this.intervals[interval]}&limit=${Math.min(limit, 300)}${endTime ? `&after=${endTime}` : ''}`;
    let r = await getJSON(`${this.rest}/market/candles?${q}`);
    if ((!r.data || !r.data.length) && endTime) r = await getJSON(`${this.rest}/market/history-candles?${q.replace(/limit=\d+/, 'limit=100')}`);
    if (r.code !== '0') throw new Error(r.msg);
    return r.data.map((k) => bar(Math.floor(+k[0] / 1000), k[1], k[2], k[3], k[4], k[5])).reverse();
  }
  _q(t) { const last = +t.last, open = +t.open24h; return { symbol: t.instId, last, change: last - open, changePct: open ? (last / open - 1) * 100 : 0, volume: +t.vol24h, quoteVolume: +t.volCcy24h, high: +t.high24h, low: +t.low24h, open }; }
  async tickers(symbols) { const r = await getJSON(`${this.rest}/market/tickers?instType=SPOT`); const want = new Set(symbols); return r.data.filter((t) => want.has(t.instId)).map((t) => this._q(t)); }
  stream(spec, onEvent, onStatus) {
    const pub = [...new Set([...(spec.tickers || []), spec.chart?.symbol].filter(Boolean))].map((instId) => ({ channel: 'tickers', instId }));
    if (spec.chart) pub.push({ channel: 'trades', instId: spec.chart.symbol }, { channel: 'books5', instId: spec.chart.symbol });
    const handle = (m) => {
      if (!m.arg || !m.data) return; const { channel, instId } = m.arg;
      if (channel === 'tickers') for (const t of m.data) onEvent({ type: 'ticker', symbol: instId, quote: this._q(t) });
      else if (channel === 'trades') for (const t of m.data) onEvent({ type: 'trade', symbol: instId, price: +t.px, qty: +t.sz, side: t.side, time: +t.ts });
      else if (channel === 'books5') for (const b of m.data) { const bids = b.bids.map(([p, q]) => [+p, +q]), asks = b.asks.map(([p, q]) => [+p, +q]); onEvent({ type: 'book', symbol: instId, bids, asks }); if (bids[0] && asks[0]) onEvent({ type: 'bookTicker', symbol: instId, bid: bids[0][0], ask: asks[0][0], bidQty: bids[0][1], askQty: asks[0][1] }); }
      else if (channel.startsWith('candle')) for (const k of m.data) onEvent({ type: 'kline', symbol: instId, bar: bar(Math.floor(+k[0] / 1000), k[1], k[2], k[3], k[4], k[5]) });
    };
    const a = openSocket(this.wsPublic, { onStatus, ping: 'ping', pingInterval: 25000, onOpen: (ws) => ws.send({ op: 'subscribe', args: pub }), onMessage: handle });
    const b = spec.chart ? openSocket(this.wsBusiness, { ping: 'ping', pingInterval: 25000, onOpen: (ws) => ws.send({ op: 'subscribe', args: [{ channel: `candle${this.intervals[spec.chart.interval]}`, instId: spec.chart.symbol }] }), onMessage: handle }) : null;
    return { close() { a.close(); b?.close(); } };
  }
}

// ---- Upbit / Bithumb (identical v1 API, KRW markets) ----------------------
class UpbitLike extends Exchange {
  constructor(id, name, rest, ws) { super(id, name, { quoteStyle: 'prefix', country: 'KR' }); this.rest = rest; this.ws = ws; this.intervals = { '1m': 'minutes/1', '3m': 'minutes/3', '5m': 'minutes/5', '15m': 'minutes/15', '30m': 'minutes/30', '1h': 'minutes/60', '4h': 'minutes/240', '1d': 'days', '1w': 'weeks', '1M': 'months' }; this.derivedKlines = true; }
  async _fetchSymbols() { const r = await getJSON(`${this.rest}/market/all?is_details=false`); return r.map((m) => { const [quote, base] = m.market.split('-'); return { symbol: m.market, base, quote, name: `${m.english_name} / ${quote}`, korean: m.korean_name }; }); }
  async klines(symbol, interval, { limit = 200, endTime } = {}) {
    const u = new URL(`${this.rest}/candles/${this.intervals[interval]}`); u.searchParams.set('market', symbol); u.searchParams.set('count', String(Math.min(limit, 200))); if (endTime) u.searchParams.set('to', new Date(endTime).toISOString());
    const r = await getJSON(u);
    return r.map((c) => bar(Math.floor(Date.parse(c.candle_date_time_utc + 'Z') / 1000), c.opening_price, c.high_price, c.low_price, c.trade_price, c.candle_acc_trade_volume)).reverse();
  }
  _q(t) { const code = t.market || t.code; return { symbol: code, last: +t.trade_price, change: +t.signed_change_price, changePct: +t.signed_change_rate * 100, volume: +t.acc_trade_volume_24h, quoteVolume: +t.acc_trade_price_24h, high: +t.high_price, low: +t.low_price, open: +t.opening_price }; }
  async tickers(symbols) { if (!symbols.length) return []; const r = await getJSON(`${this.rest}/ticker?markets=${symbols.join(',')}`); return r.map((t) => this._q(t)); }
  stream(spec, onEvent, onStatus) {
    const codes = [...new Set([...(spec.tickers || []), spec.chart?.symbol].filter(Boolean))];
    const sub = [{ ticket: `rea-${Date.now().toString(36)}` }, { type: 'ticker', codes }];
    if (spec.chart) sub.push({ type: 'trade', codes: [spec.chart.symbol] }, { type: 'orderbook', codes: [spec.chart.symbol] });
    sub.push({ format: 'DEFAULT' });
    let fails = 0, poll = null;
    const sock = openSocket(this.ws, {
      onOpen: (ws) => ws.send(sub),
      onStatus: (st, e) => { if (st === 'error' && ++fails >= 2 && !poll) { sock.close(); poll = pollingStream(this, spec, onEvent, onStatus); } else onStatus?.(st, e); },
      onMessage: (m) => {
        if (m.type === 'ticker') onEvent({ type: 'ticker', symbol: m.code, quote: this._q(m) });
        else if (m.type === 'trade') onEvent({ type: 'trade', symbol: m.code, price: +m.trade_price, qty: +m.trade_volume, side: m.ask_bid === 'BID' ? 'buy' : 'sell', time: +m.trade_timestamp });
        else if (m.type === 'orderbook') { const u = m.orderbook_units || []; const bids = u.map((x) => [+x.bid_price, +x.bid_size]), asks = u.map((x) => [+x.ask_price, +x.ask_size]); onEvent({ type: 'book', symbol: m.code, bids, asks }); if (bids[0] && asks[0]) onEvent({ type: 'bookTicker', symbol: m.code, bid: bids[0][0], ask: asks[0][0], bidQty: bids[0][1], askQty: asks[0][1] }); }
      },
    });
    return { close() { sock.close(); poll?.close(); } };
  }
}

// ---- Coinbase Exchange -----------------------------------------------------
class Coinbase extends Exchange {
  constructor() { super('COINBASE', 'Coinbase', { quoteStyle: 'dash', country: 'US' }); this.rest = 'https://api.exchange.coinbase.com'; this.ws = 'wss://ws-feed.exchange.coinbase.com'; this.intervals = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '6h': 21600, '1d': 86400 }; this.derivedKlines = true; }
  async _fetchSymbols() { const r = await getJSON(`${this.rest}/products`); return r.filter((p) => p.status === 'online' && !p.trading_disabled).map((p) => ({ symbol: p.id, base: p.base_currency, quote: p.quote_currency, name: `${coinName(p.base_currency)} / ${coinName(p.quote_currency)}` })); }
  async klines(symbol, interval, { limit = 300, endTime } = {}) {
    const g = this.intervals[interval]; const n = Math.min(limit, 300); const end = endTime ? Math.floor(endTime / 1000) : Math.floor(Date.now() / 1000) + g; const start = end - n * g;
    const r = await getJSON(`${this.rest}/products/${symbol}/candles?granularity=${g}&start=${new Date(start * 1000).toISOString()}&end=${new Date(end * 1000).toISOString()}`);
    return r.map((k) => bar(k[0], k[3], k[2], k[1], k[4], k[5])).reverse();
  }
  async tickers(symbols) {
    return (await Promise.all(symbols.slice(0, 25).map(async (s) => { try { const t = await getJSON(`${this.rest}/products/${s}/stats`); const last = +t.last, open = +t.open; return { symbol: s, last, change: last - open, changePct: open ? (last / open - 1) * 100 : 0, volume: +t.volume, quoteVolume: +t.volume * last, high: +t.high, low: +t.low, open }; } catch { return null; } }))).filter(Boolean);
  }
  stream(spec, onEvent, onStatus) {
    const ids = [...new Set([...(spec.tickers || []), spec.chart?.symbol].filter(Boolean))];
    const channels = [{ name: 'ticker', product_ids: ids }]; if (spec.chart) channels.push({ name: 'matches', product_ids: [spec.chart.symbol] });
    return openSocket(this.ws, {
      onStatus, onOpen: (ws) => ws.send({ type: 'subscribe', channels }),
      onMessage: (m) => {
        if (m.type === 'ticker' && m.price) { const last = +m.price, open = +m.open_24h; onEvent({ type: 'ticker', symbol: m.product_id, quote: { symbol: m.product_id, last, change: last - open, changePct: open ? (last / open - 1) * 100 : 0, volume: +m.volume_24h, quoteVolume: +m.volume_24h * last, high: +m.high_24h, low: +m.low_24h, open } }); if (m.best_bid) { onEvent({ type: 'bookTicker', symbol: m.product_id, bid: +m.best_bid, ask: +m.best_ask, bidQty: +m.best_bid_size, askQty: +m.best_ask_size }); onEvent({ type: 'book', symbol: m.product_id, bids: [[+m.best_bid, +m.best_bid_size]], asks: [[+m.best_ask, +m.best_ask_size]] }); } }
        else if (m.type === 'match' || m.type === 'last_match') onEvent({ type: 'trade', symbol: m.product_id, price: +m.price, qty: +m.size, side: m.side === 'buy' ? 'sell' : 'buy', time: Date.parse(m.time) });
      },
    });
  }
}

// ---- Demo (offline) ---------------------------------------------------------
function mulberry32(a) { return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function hash(s) { let h = 2166136261; for (const c of s) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }
class Demo extends Exchange {
  constructor() { super('DEMO', 'Demo (offline)'); this.intervals = BINANCE_IV; this._state = new Map(); }
  async _fetchSymbols() { return ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'].map((s) => ({ symbol: s, ...splitPair(s), name: this.info(s).name })); }
  _series(symbol, interval) {
    const key = `${symbol}:${interval}`; if (this._state.has(key)) return this._state.get(key);
    const sec = intervalById(interval).sec, rnd = mulberry32(hash(key)), base = { BTCUSDT: 82000, ETHUSDT: 2400, SOLUSDT: 140 }[symbol] || 10, n = 3000;
    const start = Math.floor((Date.now() / 1000 - n * sec) / sec) * sec, vol = Math.sqrt(sec / 86400) * 0.025, bars = []; let p = base * 0.8;
    for (let i = 0; i < n; i++) { const o = p, c = o * Math.exp((rnd() - 0.5) * vol * 2 + (base - p) / base * 0.002); bars.push(bar(start + i * sec, o, Math.max(o, c) * (1 + rnd() * vol * 0.6), Math.min(o, c) * (1 - rnd() * vol * 0.6), c, 20 + rnd() * 80)); p = c; }
    const s = { bars, rnd, sec }; this._state.set(key, s); return s;
  }
  async klines(symbol, interval, { limit = 1000, endTime } = {}) { const { bars } = this._series(symbol, interval); let end = bars.length; if (endTime) { const t = Math.floor(endTime / 1000); end = bars.findIndex((b) => b.time > t); if (end < 0) end = bars.length; } return bars.slice(Math.max(0, end - limit), end).map((b) => ({ ...b })); }
  async tickers(symbols) { return symbols.map((symbol) => { const { bars } = this._series(symbol, '1h'); const last = bars[bars.length - 1].close, open = bars[bars.length - 25].open; return { symbol, last, change: last - open, changePct: (last / open - 1) * 100, volume: 1000, quoteVolume: 1000 * last, high: last, low: last, open }; }); }
  stream(spec, onEvent, onStatus) {
    onStatus?.('open');
    const timer = setInterval(() => {
      for (const s of new Set([...(spec.tickers || []), spec.chart?.symbol].filter(Boolean))) {
        const st = this._series(s, spec.chart?.interval || '1m'); const bars = st.bars; let last = bars[bars.length - 1]; const now = Math.floor(Date.now() / 1000), bs = Math.floor(now / st.sec) * st.sec;
        if (bs > last.time) { last = bar(bs, last.close, last.close, last.close, last.close, 0); bars.push(last); }
        const c = last.close * Math.exp((st.rnd() - 0.5) * 0.0008); last.close = c; last.high = Math.max(last.high, c); last.low = Math.min(last.low, c); last.volume += st.rnd();
        if (spec.chart?.symbol === s) { onEvent({ type: 'kline', symbol: s, bar: { ...last } }); onEvent({ type: 'trade', symbol: s, price: c, qty: st.rnd(), side: st.rnd() > 0.5 ? 'buy' : 'sell', time: Date.now() }); onEvent({ type: 'bookTicker', symbol: s, bid: c * 0.99995, ask: c * 1.00005, bidQty: 1, askQty: 1 }); onEvent({ type: 'book', symbol: s, bids: Array.from({ length: 10 }, (_, i) => [c * (1 - 0.0001 * (i + 1)), 1 + i]), asks: Array.from({ length: 10 }, (_, i) => [c * (1 + 0.0001 * (i + 1)), 1 + i]) }); }
        const open = bars[Math.max(0, bars.length - 25)].open; onEvent({ type: 'ticker', symbol: s, quote: { symbol: s, last: c, change: c - open, changePct: (c / open - 1) * 100, volume: 1000, quoteVolume: 1000 * c, high: c, low: c, open } });
      }
    }, 1000);
    return { close() { clearInterval(timer); onStatus?.('closed'); } };
  }
}

// ---- 달러 시세(BTCUSD) ----------------------------------------------------
// 이 프로그램의 서버가 Coinbase·Bitstamp·Kraken 평균으로 만든다(hullbot/usd.py). 봇의 신호와 같은 봉이다.
class UsdIndex extends Exchange {
  constructor() { super('INDEX', 'USD 평균'); this.intervals = BINANCE_IV; }
  async _fetchSymbols() { return [{ symbol: 'BTCUSD', base: 'BTC', quote: 'USD', name: this.info('BTCUSD').name }]; }
  async klines(symbol, interval, { limit = 1000, endTime } = {}) { return (await getJSON(`/api/klines?interval=${interval}&limit=${Math.min(limit, 1000)}${endTime ? `&end=${endTime}` : ''}`, 30000)).map((k) => bar(Math.floor(k[0] / 1000), k[1], k[2], k[3], k[4], k[5])); }
  async tickers(symbols) { return [{ symbol: symbols[0], ...(await getJSON('/api/day', 30000)) }]; }
  stream(spec, onEvent, onStatus) {
    let stopped = false, n = 0; const symbol = spec.chart?.symbol || spec.tickers[0];
    const tick = async () => {
      try {
        if (spec.chart && !document.hidden) for (const b of await this.klines(symbol, spec.chart.interval, { limit: 2 })) { if (stopped) return; onEvent({ type: 'kline', symbol, bar: b }); onEvent({ type: 'bookTicker', symbol, bid: b.close, ask: b.close }); }
        if (n++ % 15 === 0) for (const q of await this.tickers([symbol])) if (!stopped) onEvent({ type: 'ticker', symbol, quote: q });
        if (!stopped) onStatus?.('open');
      } catch (e) { if (!stopped) onStatus?.('error', e); }
      if (!stopped) setTimeout(tick, 1500);
    };
    tick();
    return { close() { stopped = true; onStatus?.('closed'); } };
  }
}

// ---- registry --------------------------------------------------------------
export const EXCHANGES = {
  INDEX: new UsdIndex(),
  BINANCE: new Binance(),
  BYBIT: new Bybit(),
  OKX: new OKX(),
  UPBIT: new UpbitLike('UPBIT', 'Upbit', 'https://api.upbit.com/v1', 'wss://api.upbit.com/websocket/v1'),
  BITHUMB: new UpbitLike('BITHUMB', 'Bithumb', 'https://api.bithumb.com/v1', 'wss://ws-api.bithumb.com/websocket/v1'),
  COINBASE: new Coinbase(),
  DEMO: new Demo(),
};
export const exchangeOf = (id) => EXCHANGES[parseId(id).exchange] || EXCHANGES.BINANCE;
export function symbolInfo(id) { const { exchange, symbol } = parseId(id); return (EXCHANGES[exchange] || EXCHANGES.BINANCE).info(symbol); }

// Default watchlist (grouped like TradingView's sections).
export const DEFAULT_WATCHLIST = [
  { group: '트레이딩뷰 기준', ids: ['INDEX:BTCUSD'] },
  { group: 'Binance', ids: ['BINANCE:BTCUSDT', 'BINANCE:ETHUSDT', 'BINANCE:BNBUSDT', 'BINANCE:SOLUSDT', 'BINANCE:XRPUSDT', 'BINANCE:DOGEUSDT'] },
  { group: '무기한 선물', ids: ['BINANCE:BTCUSDT.P', 'BINANCE:ETHUSDT.P', 'BINANCE:SOLUSDT.P'] },
  { group: '업비트 원화', ids: ['UPBIT:KRW-BTC', 'UPBIT:KRW-ETH', 'UPBIT:KRW-XRP', 'UPBIT:KRW-SOL'] },
  { group: '글로벌', ids: ['BYBIT:BTCUSDT', 'OKX:BTC-USDT', 'COINBASE:BTC-USD', 'BITHUMB:KRW-BTC'] },
];

// Load `count` bars ending at `endTime` (ms) by paging REST calls.
export async function loadHistory(id, interval, count, endTime) {
  const ex = exchangeOf(id); const { symbol } = parseId(id);
  const out = []; let end = endTime; let guard = 0;
  while (out.length < count && guard++ < 40) {
    const page = await ex.klines(symbol, interval, { limit: count - out.length, endTime: end });
    if (!page.length) break;
    // de-duplicate overlap at the seam
    const firstKnown = out[0]?.time ?? Infinity;
    const fresh = page.filter((b) => b.time < firstKnown);
    if (!fresh.length) break;
    out.unshift(...fresh);
    end = fresh[0].time * 1000 - 1;
    if (page.length < 2) break;
  }
  return out;
}

// Probe which exchanges answer from this browser (CORS + reachability).
export async function probeExchanges() {
  const res = {};
  await Promise.all(Object.values(EXCHANGES).filter((e) => e.id !== 'DEMO').map(async (e) => { const t0 = performance.now(); try { await e.klines(e.id === 'UPBIT' || e.id === 'BITHUMB' ? 'KRW-BTC' : e.id === 'OKX' ? 'BTC-USDT' : e.id === 'COINBASE' ? 'BTC-USD' : 'BTCUSDT', '1m', { limit: 2 }); res[e.id] = Math.round(performance.now() - t0); } catch { res[e.id] = null; } }));
  return res;
}
