// ------------------------------------------------------------------
// Drawing layer: an overlay <canvas> on top of the lightweight-charts
// pane. Reproduces the left-toolbar tools REA found on tradingview.com
// (Cross, Trendline, Horizontal/Vertical line, Rectangle, Fib retracement,
// Text, Measure, Magnet, Lock, Hide all, Remove objects).
//
// Points are stored as { t: chart time (unix s), p: price } so they survive
// scrolling, zooming, history prepends and resizes. x is derived through
// the logical index ((t - firstBarTime) / intervalSec) which is exact for
// 24/7 crypto series.
// ------------------------------------------------------------------

const FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
const FIB_COLORS = ['#787b86', '#f23645', '#ff9800', '#4caf50', '#089981', '#00bcd4', '#787b86'];

let nextId = 1;
const uid = () => `d${Date.now().toString(36)}${(nextId++).toString(36)}`;

export class DrawingLayer {
  constructor({ canvas, chart, getSeries, getBars, getIntervalSec, onChange, onMeasure, onSelect, onToolChange, formatPrice, theme }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.chart = chart;
    this.getSeries = getSeries;
    this.getBars = getBars;
    this.getIntervalSec = getIntervalSec;
    this.onChange = onChange || (() => {});
    this.onMeasure = onMeasure || (() => {});
    this.onSelect = onSelect || (() => {});
    this.onToolChange = onToolChange || (() => {});
    this.fmt = formatPrice || fmtPrice;
    this.theme = theme || { text: '#131722', accent: '#2962ff', bg: '#fff' };

    this.drawings = [];
    this.studyOverlays = []; // study fills / polylines rendered under the drawings
    this.tool = 'cursor';
    this.magnet = false;
    this.locked = false;
    this.hidden = false;
    this.selectedId = null;
    this.pending = null;      // drawing under construction
    this.hover = null;        // {x,y} last pointer position in canvas space
    this.measure = null;      // {a, b} measure points
    this._dragging = null;    // {id, pointIndex, start}
    this._raf = 0;

    canvas.addEventListener('mousedown', (e) => this._onDown(e));
    canvas.addEventListener('mousemove', (e) => this._onMove(e));
    canvas.addEventListener('mouseup', (e) => this._onUp(e));
    canvas.addEventListener('mouseleave', () => { this.hover = null; });
    canvas.addEventListener('dblclick', (e) => e.preventDefault());

    // Selection from the chart itself (canvas is pointer-transparent in cursor mode)
    chart.subscribeClick((param) => {
      if (this.tool !== 'cursor' || !param.point) return;
      const hit = this._hitTest(param.point.x, param.point.y);
      this.select(hit ? hit.id : null);
    });
    chart.subscribeCrosshairMove((param) => {
      if (this.tool === 'cursor' && param.point) this.hover = { x: param.point.x, y: param.point.y };
    });

    this.resize();
    this._loop();
  }

  // ---- public API -------------------------------------------------------
  setTheme(theme) { this.theme = { ...this.theme, ...theme }; }
  // overlays: [{kind:'fill', upper:[{time,value,color?}], lower:[...], color, alpha}, {kind:'polyline', points:[{t,p}], color, width}]
  setStudyOverlays(list) { this.studyOverlays = list || []; }
  setTool(tool) {
    this.tool = tool; this.pending = null;
    if (tool !== 'measure') { this.measure = null; this.onMeasure(null); }
    this.canvas.classList.toggle('armed', tool !== 'cursor');
    this.chart.applyOptions({ handleScroll: tool === 'cursor', handleScale: tool === 'cursor' });
    this.onToolChange(tool);
  }
  setMagnet(v) { this.magnet = !!v; }
  setLocked(v) { this.locked = !!v; }
  setHidden(v) { this.hidden = !!v; }
  list() { return this.drawings.map((d) => ({ ...d, points: d.points.map((p) => ({ ...p })) })); }
  load(list) { this.drawings = (list || []).map((d) => ({ ...d, points: d.points.map((p) => ({ ...p })) })); this.selectedId = null; }
  clear() { if (!this.drawings.length) return; this.drawings = []; this.selectedId = null; this._changed(); }
  remove(id) { const n = this.drawings.length; this.drawings = this.drawings.filter((d) => d.id !== id); if (this.selectedId === id) this.selectedId = null; if (n !== this.drawings.length) this._changed(); }
  toggleVisible(id) { const d = this.drawings.find((x) => x.id === id); if (d) { d.hidden = !d.hidden; this._changed(); } }
  deleteSelected() { if (this.selectedId && !this.locked) this.remove(this.selectedId); }
  select(id) { this.selectedId = id; this.onSelect(id); }
  shiftTimes(delta) { for (const d of this.drawings) for (const p of d.points) p.t += delta; }
  cancel() { this.pending = null; this.measure = null; this.onMeasure(null); if (this.tool !== 'cursor') this.setTool('cursor'); }

  resize() {
    const el = this.chart.chartElement();
    const w = el.clientWidth, h = el.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(w * dpr); this.canvas.height = Math.round(h * dpr);
    this.canvas.style.width = `${w}px`; this.canvas.style.height = `${h}px`;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.w = w; this.h = h;
  }

  // ---- coordinate mapping -----------------------------------------------
  _bars() { return this.getBars() || []; }
  _logicalFromTime(t) { const b = this._bars(); if (!b.length) return null; return (t - b[0].time) / this.getIntervalSec(); }
  _timeFromLogical(l) { const b = this._bars(); if (!b.length) return null; return b[0].time + l * this.getIntervalSec(); }
  xOf(t) { const l = this._logicalFromTime(t); if (l === null) return null; const x = this.chart.timeScale().logicalToCoordinate(l); return x === null ? null : x; }
  yOf(p) { const s = this.getSeries(); if (!s) return null; const y = s.priceToCoordinate(p); return y === null ? null : y; }
  pointFromXY(x, y, snap = this.magnet) {
    const l = this.chart.timeScale().coordinateToLogical(x);
    const s = this.getSeries();
    if (l === null || !s) return null;
    const lr = Math.round(l);
    const t = this._timeFromLogical(lr);
    let p = s.coordinateToPrice(y);
    if (p === null || t === null) return null;
    if (snap) {
      const bars = this._bars(); const bar = bars[lr];
      if (bar) {
        let best = null, bd = 30;
        for (const v of [bar.open, bar.high, bar.low, bar.close]) { const yy = this.yOf(v); if (yy !== null) { const d = Math.abs(yy - y); if (d < bd) { bd = d; best = v; } } }
        if (best !== null) p = best;
      }
    }
    return { t, p };
  }
  _paneRect() {
    let ph = this.h;
    try { ph = this.chart.panes()[0].getHeight(); } catch { ph = this.h - this.chart.timeScale().height(); }
    let pw = this.w;
    try { pw = this.w - this.chart.priceScale('right').width(); } catch { /* keep */ }
    return { w: pw, h: ph };
  }

  // ---- pointer handling ---------------------------------------------------
  _xy(e) { const r = this.canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
  _onDown(e) {
    if (this.tool === 'cursor') return;
    const { x, y } = this._xy(e);
    const pt = this.pointFromXY(x, y); if (!pt) return;
    e.preventDefault();
    if (this.tool === 'measure') { this.measure = { a: pt, b: pt, live: true }; return; }
    if (this.tool === 'hline' || this.tool === 'vline') { this._commit({ type: this.tool, points: [pt] }); return; }
    if (this.tool === 'text') {
      const text = window.prompt('Text', '');
      if (text) this._commit({ type: 'text', points: [pt], text });
      else this.setTool('cursor');
      return;
    }
    if (!this.pending) { this.pending = { type: this.tool, points: [pt, pt] }; return; }
    this.pending.points[1] = pt;
    this._commit(this.pending); this.pending = null;
  }
  _onMove(e) {
    const { x, y } = this._xy(e); this.hover = { x, y };
    if (this.tool === 'cursor') return;
    const pt = this.pointFromXY(x, y); if (!pt) return;
    if (this.pending) this.pending.points[1] = pt;
    if (this.measure?.live) { this.measure.b = pt; this._emitMeasure(); }
  }
  _onUp() {
    if (this.measure?.live) {
      this.measure.live = false;
      if (this.measure.a.t === this.measure.b.t && this.measure.a.p === this.measure.b.p) { this.measure = null; this.onMeasure(null); }
    }
  }
  _commit(d) {
    if (this.locked) { this.setTool('cursor'); return; }
    this.drawings.push({ id: uid(), color: this.theme.accent, ...d });
    this.selectedId = null;
    this._changed();
    this.setTool('cursor');
  }
  _changed() { this.onChange(this.list()); }
  _emitMeasure() {
    const m = this.measure; if (!m) return;
    const bars = this._bars(); const sec = this.getIntervalSec();
    const dp = m.b.p - m.a.p; const pct = m.a.p ? dp / m.a.p * 100 : 0;
    const nBars = Math.round((m.b.t - m.a.t) / sec);
    const dur = Math.abs(m.b.t - m.a.t);
    const xb = this.xOf(m.b.t), yb = this.yOf(m.b.p);
    const vol = bars.filter((b) => b.time >= Math.min(m.a.t, m.b.t) && b.time <= Math.max(m.a.t, m.b.t)).reduce((a, b) => a + b.volume, 0);
    this.onMeasure({ dp, pct, nBars, dur, vol, x: xb, y: yb, up: dp >= 0 });
  }

  // ---- hit testing --------------------------------------------------------
  _segDist(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1, dy = y2 - y1; const l2 = dx * dx + dy * dy;
    let t = l2 ? ((px - x1) * dx + (py - y1) * dy) / l2 : 0; t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
  }
  _hitTest(x, y) {
    const { w } = this._paneRect();
    for (let i = this.drawings.length - 1; i >= 0; i--) {
      const d = this.drawings[i]; if (d.hidden) continue;
      const P = d.points.map((p) => ({ x: this.xOf(p.t), y: this.yOf(p.p) }));
      if (P.some((p) => p.x === null || p.y === null)) continue;
      switch (d.type) {
        case 'trendline': if (this._segDist(x, y, P[0].x, P[0].y, P[1].x, P[1].y) < 6) return d; break;
        case 'hline': if (Math.abs(y - P[0].y) < 6) return d; break;
        case 'vline': if (Math.abs(x - P[0].x) < 6) return d; break;
        case 'rect': { const x1 = Math.min(P[0].x, P[1].x), x2 = Math.max(P[0].x, P[1].x), y1 = Math.min(P[0].y, P[1].y), y2 = Math.max(P[0].y, P[1].y); if (x >= x1 - 4 && x <= x2 + 4 && y >= y1 - 4 && y <= y2 + 4) return d; break; }
        case 'fib': { const x1 = Math.min(P[0].x, P[1].x), x2 = Math.max(P[0].x, P[1].x); if (x >= x1 - 4 && x <= Math.max(x2, w) + 4) { for (const lv of FIB_LEVELS) { const yy = this.yOf(d.points[0].p + (d.points[1].p - d.points[0].p) * lv); if (yy !== null && Math.abs(y - yy) < 5) return d; } } break; }
        case 'text': if (Math.abs(x - P[0].x) < 60 && Math.abs(y - P[0].y) < 12) return d; break;
      }
    }
    return null;
  }

  // ---- rendering ------------------------------------------------------------
  _loop() { this._raf = requestAnimationFrame(() => { this.render(); this._loop(); }); }
  destroy() { cancelAnimationFrame(this._raf); }

  render() {
    const ctx = this.ctx; ctx.clearRect(0, 0, this.w, this.h);
    const { w, h } = this._paneRect();
    ctx.save(); ctx.beginPath(); ctx.rect(0, 0, w, h); ctx.clip();
    for (const o of this.studyOverlays) this._drawOverlay(ctx, o, w);
    if (this.hidden && !this.pending && !this.measure) { ctx.restore(); return; }
    if (!this.hidden) for (const d of this.drawings) if (!d.hidden) this._draw(ctx, d, d.id === this.selectedId, w, h);
    if (this.pending) this._draw(ctx, { ...this.pending, color: this.theme.accent, preview: true }, false, w, h);
    if (this.measure) this._drawMeasure(ctx, this.measure, w, h);
    if (this.tool !== 'cursor' && this.hover && !this.pending) {
      // Crosshair helper while a tool is armed
      ctx.strokeStyle = this.theme.text; ctx.globalAlpha = .35; ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(this.hover.x, 0); ctx.lineTo(this.hover.x, h); ctx.moveTo(0, this.hover.y); ctx.lineTo(w, this.hover.y); ctx.stroke();
      ctx.setLineDash([]); ctx.globalAlpha = 1;
    }
    ctx.restore();
  }

  _visibleIndexRange(n) {
    const r = this.chart.timeScale().getVisibleLogicalRange(); if (!r) return [0, n];
    return [Math.max(0, Math.floor(r.from) - 1), Math.min(n, Math.ceil(r.to) + 2)];
  }
  _drawOverlay(ctx, o, w) {
    if (o.kind === 'fill') {
      const up = o.upper, lo = o.lower; if (!up.length || !lo.length) return;
      // align by time (both arrays sorted by time)
      const loByTime = new Map(lo.map((p) => [p.time, p]));
      const pts = []; for (const u of up) { const l = loByTime.get(u.time); if (l) pts.push([u, l]); }
      if (pts.length < 2) return;
      // 지표는 앞부분 봉이 비어 있으므로, 봉 번호를 띠의 번호로 옮긴다(끝은 서로 같다)
      const n = this._bars().length, off = n - pts.length; const [a, b] = this._visibleIndexRange(n);
      const seg = pts.slice(Math.max(0, a - off), Math.max(0, b - off) + 1);
      let i = 0;
      while (i < seg.length) {
        const color = seg[i][0].color || o.color || this.theme.accent; let j = i;
        while (j < seg.length && (seg[j][0].color || o.color || this.theme.accent) === color) j++;
        const run = seg.slice(i, Math.min(seg.length, j + 1));
        ctx.beginPath(); let started = false;
        for (const [u] of run) { const x = this.xOf(u.time), y = this.yOf(u.value); if (x === null || y === null) continue; if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y); }
        for (let k = run.length - 1; k >= 0; k--) { const l = run[k][1]; const x = this.xOf(l.time), y = this.yOf(l.value); if (x === null || y === null) continue; ctx.lineTo(x, y); }
        ctx.closePath(); ctx.fillStyle = color; ctx.globalAlpha = o.alpha ?? 0.15; ctx.fill(); ctx.globalAlpha = 1;
        i = j;
      }
    } else if (o.kind === 'polyline') {
      ctx.strokeStyle = o.color || this.theme.accent; ctx.lineWidth = o.width || 1; ctx.beginPath(); let started = false;
      for (const p of o.points) { const x = this.xOf(p.t), y = this.yOf(p.p); if (x === null || y === null) continue; if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y); }
      ctx.stroke();
    } else if (o.kind === 'labels') {
      // Pine plotshape() / label.new() equivalents: label boxes and triangles anchored above/below bars.
      const bars = this._bars(); if (!bars.length) return;
      const r = this.chart.timeScale().getVisibleLogicalRange(); const sec = this.getIntervalSec();
      const tMin = r ? bars[0].time + (r.from - 2) * sec : -Infinity, tMax = r ? bars[0].time + (r.to + 2) * sec : Infinity;
      ctx.font = `${o.size === 'tiny' ? 9 : 11}px ${this.theme.font || 'sans-serif'}`; ctx.textAlign = 'center';
      for (const m of o.items) {
        if (m.t < tMin || m.t > tMax) continue;
        const bar = this._barAt(m.t, bars); if (!bar) continue;
        const x = this.xOf(m.t); const above = m.position === 'above'; const y = this.yOf(above ? bar.high : bar.low); if (x === null || y === null) continue;
        const dir = above ? -1 : 1; const base = y + dir * (6 + (o.gap || 0));
        ctx.fillStyle = m.color;
        if (m.shape === 'label') {
          const tw = ctx.measureText(m.text).width + 10, th = o.size === 'tiny' ? 14 : 17; const top = above ? base - th - 4 : base + 4;
          ctx.beginPath(); ctx.moveTo(x, base); ctx.lineTo(x - 4, above ? base - 4 : base + 4); ctx.lineTo(x + 4, above ? base - 4 : base + 4); ctx.closePath(); ctx.fill();
          ctx.beginPath(); ctx.roundRect(x - tw / 2, top, tw, th, 3); ctx.fill();
          ctx.fillStyle = m.textColor || '#fff'; ctx.textBaseline = 'middle'; ctx.fillText(m.text, x, top + th / 2 + 0.5);
        } else {
          // triangle pointing at the bar, text beyond it
          ctx.beginPath(); ctx.moveTo(x, base); ctx.lineTo(x - 5, base + dir * 8); ctx.lineTo(x + 5, base + dir * 8); ctx.closePath(); ctx.fill();
          if (m.text) { ctx.fillStyle = m.textColor || this.theme.text; ctx.textBaseline = above ? 'bottom' : 'top'; ctx.fillText(m.text, x, base + dir * 10); }
        }
      }
      ctx.textAlign = 'start';
    }
    void w;
  }
  _barAt(t, bars = this._bars()) {
    let lo = 0, hi = bars.length - 1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; const v = bars[mid].time; if (v === t) return bars[mid]; if (v < t) lo = mid + 1; else hi = mid - 1; }
    return null;
  }

  _draw(ctx, d, selected, w, h) {
    const P = d.points.map((p) => ({ x: this.xOf(p.t), y: this.yOf(p.p) }));
    if (P.some((p) => p.x === null || p.y === null)) return;
    const color = d.color || this.theme.accent;
    ctx.lineWidth = selected ? 2.5 : 1.5; ctx.strokeStyle = color; ctx.fillStyle = color; ctx.font = '11px sans-serif';
    switch (d.type) {
      case 'trendline':
        ctx.beginPath(); ctx.moveTo(P[0].x, P[0].y); ctx.lineTo(P[1].x, P[1].y); ctx.stroke();
        break;
      case 'hline': {
        ctx.beginPath(); ctx.moveTo(0, P[0].y); ctx.lineTo(w, P[0].y); ctx.stroke();
        const label = this.fmt(d.points[0].p); const tw = ctx.measureText(label).width + 8;
        ctx.fillRect(w - tw, P[0].y - 8, tw, 16); ctx.fillStyle = '#fff'; ctx.textBaseline = 'middle'; ctx.fillText(label, w - tw + 4, P[0].y);
        break; }
      case 'vline':
        ctx.beginPath(); ctx.moveTo(P[0].x, 0); ctx.lineTo(P[0].x, h); ctx.stroke();
        break;
      case 'rect': {
        const x = Math.min(P[0].x, P[1].x), y = Math.min(P[0].y, P[1].y), rw = Math.abs(P[1].x - P[0].x), rh = Math.abs(P[1].y - P[0].y);
        ctx.globalAlpha = .15; ctx.fillRect(x, y, rw, rh); ctx.globalAlpha = 1; ctx.strokeRect(x, y, rw, rh);
        break; }
      case 'fib': {
        const x1 = Math.min(P[0].x, P[1].x), x2 = Math.max(P[0].x, P[1].x);
        const p0 = d.points[0].p, p1 = d.points[1].p;
        ctx.setLineDash([4, 3]); ctx.strokeStyle = this.theme.text; ctx.globalAlpha = .4;
        ctx.beginPath(); ctx.moveTo(P[0].x, P[0].y); ctx.lineTo(P[1].x, P[1].y); ctx.stroke(); ctx.setLineDash([]); ctx.globalAlpha = 1;
        FIB_LEVELS.forEach((lv, i) => {
          const price = p0 + (p1 - p0) * lv; const y = this.yOf(price); if (y === null) return;
          ctx.strokeStyle = FIB_COLORS[i]; ctx.fillStyle = FIB_COLORS[i]; ctx.lineWidth = selected ? 2 : 1;
          ctx.beginPath(); ctx.moveTo(x1, y); ctx.lineTo(x2, y); ctx.stroke();
          if (i < FIB_LEVELS.length - 1) { const ny = this.yOf(p0 + (p1 - p0) * FIB_LEVELS[i + 1]); if (ny !== null) { ctx.globalAlpha = .07; ctx.fillRect(x1, Math.min(y, ny), x2 - x1, Math.abs(ny - y)); ctx.globalAlpha = 1; } }
          ctx.textBaseline = 'bottom'; ctx.fillText(`${lv.toFixed(3)} (${this.fmt(price)})`, x1 + 4, y - 2);
        });
        break; }
      case 'text':
        ctx.font = 'bold 13px sans-serif'; ctx.textBaseline = 'middle'; ctx.fillText(d.text || '', P[0].x + 6, P[0].y);
        ctx.beginPath(); ctx.arc(P[0].x, P[0].y, 2.5, 0, Math.PI * 2); ctx.fill();
        break;
    }
    if (selected || d.preview) {
      ctx.fillStyle = this.theme.bg; ctx.strokeStyle = color; ctx.lineWidth = 1.5;
      for (const p of P) { ctx.beginPath(); ctx.arc(p.x, p.y, 4, 0, Math.PI * 2); ctx.fill(); ctx.stroke(); }
    }
  }

  _drawMeasure(ctx, m, w, h) {
    const ax = this.xOf(m.a.t), ay = this.yOf(m.a.p), bx = this.xOf(m.b.t), by = this.yOf(m.b.p);
    if ([ax, ay, bx, by].some((v) => v === null)) return;
    const up = m.b.p >= m.a.p; const col = up ? '#089981' : '#f23645';
    ctx.fillStyle = col; ctx.globalAlpha = .12; ctx.fillRect(Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay)); ctx.globalAlpha = 1;
    ctx.strokeStyle = col; ctx.lineWidth = 1.5; ctx.strokeRect(Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay));
    ctx.beginPath(); ctx.moveTo((ax + bx) / 2, ay); ctx.lineTo((ax + bx) / 2, by); ctx.moveTo(ax, (ay + by) / 2); ctx.lineTo(bx, (ay + by) / 2); ctx.stroke();
  }
}

export function fmtPrice(p) {
  if (!isFinite(p)) return '—';
  const a = Math.abs(p);
  const digits = a >= 1000 ? 2 : a >= 1 ? 2 : a >= 0.01 ? 4 : 8;
  return p.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}
