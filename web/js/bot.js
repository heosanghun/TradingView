// 자동매매 패널: 서버(hullbot/server.py)의 엔진 상태를 보여 주고 켜기·끄기·설정·매도·초기화를 보낸다.
// 판단과 체결은 모두 서버에서 일어난다. 브라우저를 닫아도 매매는 계속된다.
const $ = (s) => document.querySelector(s);
export const usd = (v, sign = false) => (Number.isFinite(v) ? `${sign && v >= 0 ? '+' : ''}${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—');
export const when = (ms) => new Date(ms).toLocaleString('ko-KR', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
export const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
export const cls = (v) => (v > 0 ? 'up' : v < 0 ? 'down' : '');
const TREND = { 1: ['상승', 'up'], [-1]: ['하락', 'down'], 0: ['미정', ''] };

export const bot = { state: null };
let notify = () => {}, toast = () => {}, seenTrades = null, editing = false;

export async function call(name, body) {
  const opt = body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  const r = await fetch(`/api/${name}`, opt);
  const data = await r.json();
  if (!r.ok) throw new Error(data.error || `오류 ${r.status}`);
  return data;
}

function outlook(s) {
  if (!s.enabled) return '자동매매가 꺼져 있어 표시가 떠도 매매하지 않습니다.';
  if (!s.view) return '시세를 불러오는 중입니다.';
  const five = s.settings.strategy.startsWith('5m');
  if (five && s.view.m5 === undefined) return '5분봉으로 바꾸는 중입니다.';
  const rule = s.settings.strategy;
  if (rule === '5m-ai') return s.qty ? '보유 중입니다. 5분봉마다 AI가 매도할지 정합니다. AI가 답하지 못하면 SAT-SELL에 매도합니다.' : s.realized <= -s.settings.max_loss_usdt ? '누적 손실이 한도에 닿아 새 매수를 멈췄습니다.' : '5분봉마다 AI가 매수할지 정합니다.';
  if (s.qty && five) return '보유 중입니다. 5분봉에 SAT-SELL이 뜨면 매도합니다.';
  if (s.qty) return s.settings.strategy === '1d' ? '보유 중입니다. 일봉에 SAT-SELL이 뜨면 매도합니다.' : s.settings.strategy === '1h' ? '보유 중입니다. 1시간봉에 SAT-SELL이 뜨면 매도합니다.' : '보유 중입니다. 1시간봉에 SAT-SELL이 뜨거나 일봉이 하락으로 바뀌면 매도합니다.';
  if (s.realized <= -s.settings.max_loss_usdt) return '누적 손실이 한도에 닿아 새 매수를 멈췄습니다.';
  if (s.settings.strategy === '5m') return '다음 5분봉 AL-BUY가 뜨면 매수합니다.';
  if (rule === '5m+ai') return '다음 5분봉 AL-BUY가 뜨고 AI가 찬성하면 매수합니다.';
  if (five) return '다음 5분봉 AL-BUY가 뜨고 보조선 점수가 기준 이상이면 매수합니다.';
  if (s.settings.strategy === '1d') return '다음 일봉 AL-BUY가 뜨면 매수합니다.';
  if (s.settings.strategy === '1h+1d' && s.view.day !== 1) return '일봉이 하락이라 1시간봉 AL-BUY가 떠도 매수하지 않습니다.';
  return '다음 1시간봉 AL-BUY가 뜨면 매수합니다.';
}

function setTrend(el, v) { const [t, c] = TREND[v ?? 0]; el.textContent = t; el.className = c; }

export const pct = (v) => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(3)}%`;

// 지금 봉의 보조선이 매수 점수를 얼마나 올리고 내리는지, 그리고 시험 기간의 실제 성적
function renderLines(s) {
  const l = s.view?.lines;
  document.querySelectorAll('.only-5m').forEach((e) => { e.hidden = s.view?.m5 === undefined; });
  if (!l) { $('#bot-lines-box').hidden = true; return; }
  const t = l.test;
  $('#bot-lines-note').textContent = `2026년 시험: 매매 1회 평균 ${pct(t.learned.avg_net)} (비용 포함, ${t.learned.trades}회). 표시 전부 따를 때 ${pct(t.all.avg_net)} (${t.all.trades}회).`;
  const row = (name, v, title = '') => `<dt>${esc(name)}</dt><dd class="${cls(v)}" title="${title}">${pct(v)}</dd>`;
  $('#bot-lines').innerHTML = `${row('지금 점수(예상 수익률)', l.score, '왕복 비용을 빼기 전')}<dt>매수 기준</dt><dd>${pct(l.cut)}</dd><dt>왕복 비용</dt><dd>${(l.cost * 200).toFixed(2)}%</dd>`
    + l.parts.slice().sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).map(([n, v]) => row(n, v)).join('');
}

function render(s) {
  bot.state = s;
  document.body.classList.toggle('readonly', !!s.readonly);
  $('#bot-toggle').checked = s.enabled;
  $('#bot-status').textContent = s.error ? '재시도 중' : s.enabled ? '작동 중' : '꺼짐';
  $('#bot-status').className = `tag ${s.error ? 'off' : s.enabled ? 'on' : ''}`;
  $('#bot-status').title = s.error || '';
  $('#btn-trade').dataset.on = s.enabled && !s.error;
  const total = s.equity - s.start_balance;
  $('#bot-equity').textContent = usd(s.equity);
  $('#bot-total').textContent = `${usd(total, true)} (${total >= 0 ? '+' : ''}${(total / s.start_balance * 100).toFixed(2)}%)`;
  $('#bot-total').className = cls(total);
  setTrend($('#bot-m5'), s.view?.m5); renderLines(s);
  setTrend($('#bot-hour'), s.view?.hour); setTrend($('#bot-day'), s.view?.day);
  $('#bot-outlook').textContent = outlook(s);
  $('#bot-cash').textContent = usd(s.cash);
  $('#bot-qty').textContent = s.qty ? `${s.qty.toFixed(6)} BTC` : '없음';
  const open = s.value - s.cost;
  $('#bot-open').textContent = s.qty ? usd(open, true) : '—'; $('#bot-open').className = s.qty ? cls(open) : '';
  $('#bot-realized').textContent = usd(s.realized, true); $('#bot-realized').className = cls(s.realized);
  $('#bot-sell').disabled = !s.qty; $('#bot-buy').disabled = !!s.qty || !s.view;
  $('#bot-rule').textContent = s.readonly ? `${$(`#bot-strategy option[value="${s.settings.strategy}"]`).textContent}, 1회 ${usd(s.settings.order_usdt)} USDT, 손실 한도 ${usd(s.settings.max_loss_usdt)} USDT` : '';
  $('#bot-share').hidden = !s.public_url; $('#bot-share-link').textContent = s.public_url.replace('https://', ''); if (s.public_url) $('#bot-share-link').href = s.public_url;
  if (!editing) { $('#bot-strategy').value = s.settings.strategy; $('#bot-order').value = s.settings.order_usdt; $('#bot-loss').value = s.settings.max_loss_usdt; }
  $('#bot-trades').innerHTML = s.trades.slice().reverse().slice(0, 30).map((t) => `<div class="bot-row"><b class="${t.side === 'Buy' ? 'up' : 'down'}">${t.side === 'Buy' ? '매수' : '매도'}</b><span>${usd(t.price)}<small>${esc(t.time.slice(5, 16))} · ${esc(t.why)}</small></span><span class="num">${t.side === 'Buy' ? usd(t.usdt) : `<i class="${cls(t.pnl)}">${usd(t.pnl, true)}</i>`}</span></div>`).join('') || '<div class="list-empty">아직 체결이 없습니다.</div>';
  $('#bot-decisions').innerHTML = s.decisions.map((d) => `<div class="bot-row"><b>${esc(d.action)}</b><span>${esc(d.why)}<small>${when(d.bar + (d.step || 3600000))}${d.m5 === undefined ? '' : ` · 5분봉 ${TREND[d.m5][0]}`} · 1시간봉 ${TREND[d.hour][0]} · 일봉 ${TREND[d.day][0]}</small></span><span class="num">${usd(d.close)}</span></div>`).join('') || '<div class="list-empty">봉이 마감될 때마다 판단 기록이 남습니다.</div>';
  if (seenTrades !== null && s.trades.length > seenTrades) { const t = s.trades.at(-1); toast(`봇 ${t.side === 'Buy' ? '매수' : '매도'} 체결 @ ${usd(t.price)}`, t.side === 'Buy' ? 'buy' : 'alert'); }
  seenTrades = s.trades.length;
  notify(s);
}

export async function refresh() {
  try { render(await call('state')); }
  catch { $('#bot-status').textContent = '연결 끊김'; $('#bot-status').className = 'tag off'; $('#btn-trade').dataset.on = false; }
}

async function act(name, body, done) {
  try { render(await call(name, body)); if (done) toast(done); }
  catch (e) { toast(e.message, 'alert'); refresh(); }
}

export function initBot(opts) {
  notify = opts.onUpdate; toast = opts.toast;
  $('#bot-toggle').addEventListener('change', (e) => act('toggle', { enabled: e.target.checked }, e.target.checked ? '자동매매를 켰습니다' : '자동매매를 껐습니다'));
  $('#bot-settings').addEventListener('input', () => { editing = true; $('#bot-save').disabled = false; });
  $('#bot-settings').addEventListener('submit', async (e) => {
    e.preventDefault(); editing = false; $('#bot-save').disabled = true;
    await act('settings', { strategy: $('#bot-strategy').value, order_usdt: $('#bot-order').valueAsNumber, max_loss_usdt: $('#bot-loss').valueAsNumber }, '설정을 저장했습니다');
  });
  $('#bot-buy').addEventListener('click', () => { const v = Math.min(bot.state.settings.order_usdt, bot.state.cash); if (confirm(`모의 계좌에서 ${usd(v)} USDT어치를 지금 매수할까요? 매도는 봇이 규칙대로 합니다.`)) act('buy', {}); });
  $('#bot-sell').addEventListener('click', () => { if (confirm('보유 중인 모의 BTC를 지금 전부 매도할까요?')) act('sell', {}, '전량 매도했습니다'); });
  $('#bot-reset').addEventListener('click', () => {
    const v = prompt('모의 계좌를 새로 시작합니다. 시작 금액(USDT)을 입력하세요. 지난 기록은 logs 폴더에 보관됩니다.', bot.state?.start_balance ?? 1000);
    if (v !== null) act('reset', { balance: Number(v) }, '모의 계좌를 초기화했습니다');
  });
  refresh(); setInterval(refresh, 3000);
}
