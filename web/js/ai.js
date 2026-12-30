// AI 매매 메뉴: 엔비디아 무료 체험 API 키 연결, 모델 선택, 차트 분석, 질문, AI 판단 기록.
// 키는 서버(.env)에만 저장된다. 이 화면은 키가 있는지만 알 수 있다.
import { bot, call, pct, usd, when, esc, cls } from './bot.js';

const $ = (s) => document.querySelector(s);
const ANSWER = { BUY: ['매수', 'up'], SELL: ['매도', 'down'], HOLD: ['반대', ''] };
const short = (id) => (id || '').split('/').pop();
let toast = () => {}, refresh = () => {}, busy = false, history = [], filled = false;

async function run(label, name, body) {
  if (busy) return null;
  busy = true; const t0 = Date.now();
  document.querySelectorAll('#panel-ai [data-ai]').forEach((b) => { b.disabled = true; });
  const show = () => { $('#ai-wait').textContent = `${label} ${Math.round((Date.now() - t0) / 1000)}초`; };
  $('#ai-fail').hidden = true; $('#ai-wait').hidden = false; show(); const timer = setInterval(show, 1000);
  try { return await call(`ai/${name}`, body); }
  catch (e) { toast(e.message, 'alert'); $('#ai-fail').textContent = e.message; $('#ai-fail').hidden = false; return null; }
  finally { clearInterval(timer); $('#ai-wait').hidden = true; busy = false; document.querySelectorAll('#panel-ai [data-ai]').forEach((b) => { b.disabled = false; }); refresh(); }
}

function say(who, text, note = '') {
  const el = document.createElement('div'); el.className = `ai-msg ${who}`; el.textContent = text;
  if (note) { const s = document.createElement('small'); s.textContent = note; el.append(s); }
  $('#ai-log').append(el); el.scrollIntoView({ block: 'nearest' });
}

export function renderAi(s) {
  const a = s.ai; if (!a) return;
  const mine = s.settings.strategy.includes('ai');
  $('#ai-status').textContent = !a.has_key ? '키 필요' : a.error ? '오류' : mine ? 'AI 매매 중' : '연결됨';
  $('#ai-status').className = `tag ${!a.has_key || a.error ? 'off' : 'on'}`;
  $('#ai-setup').hidden = a.has_key; $('#ai-main').hidden = !a.has_key;
  $('#ai-error').hidden = !a.error; $('#ai-error').textContent = a.error;
  $('#ai-last').textContent = a.last ? `최근 답: ${short(a.last.model)}, ${a.last.secs}초${a.last.skipped.length ? ` (앞 순위 모델: ${a.last.skipped.join(', ')})` : ''}` : '아직 받은 답이 없습니다.';
  for (const [id, v] of [['#ai-rule', s.settings.strategy], ['#ai-model', s.settings.ai_model], ['#ai-effort', s.settings.ai_effort]]) { const el = $(id); if (document.activeElement !== el && [...el.options].some((o) => o.value === v)) el.value = v; }
  $('#ai-effort').disabled = !s.settings.ai_model.startsWith('moonshotai/');
  $('#ai-off').hidden = s.enabled;
  const { yes, no } = a.score; const line = (n, x) => `<dt>${n} (${x.n}회)</dt><dd class="${cls(x.avg || 0)}">${x.avg === null ? '—' : pct(x.avg)}</dd>`;
  $('#ai-score').innerHTML = line('매수하자고 한 때', yes) + line('사지 말자고 한 때', no);
  $('#ai-verdicts').innerHTML = a.verdicts.slice().reverse().map((v) => {
    const [t, c] = ANSWER[v.action] || ['답 없음', '']; const name = v.rule === '5m-ai' && v.action === 'HOLD' ? '대기' : v.rule === '5m+ai' && v.action === 'BUY' ? '찬성' : t;
    return `<div class="bot-row"><b class="${c}">${name}</b><span>${esc(v.reason || v.error)}<small>${when(v.bar + 300000)}${v.action ? ` · 확신 ${v.confidence} · ${esc(short(v.model))} ${Math.round(v.secs)}초` : ''}</small></span><span class="num">${usd(v.price)}${v.after === null ? '' : `<br><i class="${cls(v.after)}" title="1시간 뒤 변화">${pct(v.after)}</i>`}</span></div>`;
  }).join('') || '<div class="list-empty">다음 5분봉 AL-BUY가 뜨면 첫 판단이 남습니다.</div>';
}

async function fillModels() {
  if (filled) return; filled = true;
  try {
    const list = await call('ai/models');
    $('#ai-model').innerHTML = list.map((m) => `<option value="${esc(m.id)}" ${m.listed ? '' : 'disabled'}>${esc(m.name)} · ${m.score}점${m.listed ? '' : ' (제공 중단)'}</option>`).join('');
    if (bot.state) renderAi(bot.state);
  } catch { filled = false; }
}

export function initAi(opts) {
  toast = opts.toast; refresh = opts.refresh;
  const save = async (body, done) => { try { await call('settings', body); toast(done); } catch (e) { toast(e.message, 'alert'); } refresh(); };
  $('#btn-ai').addEventListener('click', () => { const b = $('.right-rail [data-panel="panel-ai"]'); if (b.getAttribute('aria-pressed') !== 'true') b.click(); });
  $('.right-rail [data-panel="panel-ai"]').addEventListener('click', fillModels);
  $('#ai-key-form').addEventListener('submit', async (e) => {
    e.preventDefault(); const key = $('#ai-key').value; $('#ai-key').value = '';
    const r = await run('키를 확인하는 중', 'key', { key });
    if (r) toast('연결했습니다. 이제 AL-BUY마다 AI가 확인합니다');
  });
  $('#ai-rule').addEventListener('change', (e) => save({ strategy: e.target.value }, '매매 규칙을 바꿨습니다'));
  $('#ai-model').addEventListener('change', (e) => save({ ai_model: e.target.value }, '모델을 바꿨습니다'));
  $('#ai-effort').addEventListener('change', (e) => save({ ai_effort: e.target.value }, '생각 깊이를 바꿨습니다'));
  $('#ai-forget').addEventListener('click', () => { if (confirm('저장된 엔비디아 키를 지울까요? AI 매매 중이면 5분봉+보조선 규칙으로 돌아갑니다.')) run('지우는 중', 'forget', {}); });
  const ask = async (label, name, question) => {
    if (busy) return; if (question) say('me', question);
    const r = await run(label, name, { question, history }); if (!r) return;
    say('ai', r.text, `${short(r.model)} · ${r.secs}초`);
    history = [...history, { role: 'user', content: question || '지금 차트를 분석해 줘' }, { role: 'assistant', content: r.text }].slice(-6).map((h) => ({ ...h, content: h.content.slice(0, 2000) }));
  };
  $('#ai-check').addEventListener('click', async () => {
    const r = await run('모델마다 물어보는 중', 'check', {}); if (!r) return;
    $('#ai-speeds').innerHTML = r.models.map((m) => `<dt>${esc(m.name)}</dt><dd class="${m.error ? 'down' : ''}">${m.error ? esc(m.error) : `${m.secs}초`}</dd>`).join('');
  });
  $('#ai-analyze').addEventListener('click', () => ask('차트를 분석하는 중', 'analyze'));
  $('#ai-chat').addEventListener('submit', (e) => { e.preventDefault(); const q = $('#ai-question').value.trim(); if (!q || busy) return; $('#ai-question').value = ''; ask('답을 만드는 중', 'chat', q); });
}
