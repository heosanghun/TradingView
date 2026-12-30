"""엔비디아 무료 체험 API(build.nvidia.com)로 AI에게 매매 판단과 차트 분석을 맡긴다.

약관(2025-09-19판)상 시험·평가용으로만 무료다. 그래서 실거래(live)에는 쓰지 않고, AI가 쓴 글은 외부 공개 화면에 내보내지 않는다.
보내는 것은 공개 시세와 지표, 보유 여부뿐이다. 계좌 금액이나 개인정보는 보내지 않는다.
"""
import json
import re
import threading
import time
import urllib.error
import urllib.request
from collections import deque
from math import isnan

from . import config, learn
from .data import DAY, HOUR, MIN5
from .strategy import signals

URL = "https://integrate.api.nvidia.com/v1/"
# (이름, 표시 이름, Artificial Analysis Intelligence Index v5.0 점수). 2026-12-31 확인, 점수가 높은 순.
MODELS = [
    ("moonshotai/kimi-k3.1-pro", "Kimi K3.1 Pro", 46),
    ("thinkingmachines/inkling-2-small", "Inkling 2 Small", 31),
    ("minimaxai/minimax-m3.1-flash", "MiniMax M3.1 Flash", 29),
    ("stepfun-ai/step-5-preview", "Step 5 Preview", 28),
    ("z-ai/glm-5.3-flash", "GLM 5.3 Flash", 28),
    ("nvidia/nemotron-3.5-super-vl-120b-a12b", "Nemotron 3.5 Super VL", 14),
    ("nvidia/nemotron-3-ultra-550b-a55b", "Nemotron 3 Ultra", 12),
]
EFFORTS = ("low", "high", "max")
FIRST_WAIT, NEXT_WAIT, DEADLINE = 190, 60, 260  # 초. 다음 5분봉이 마감되기 전에 끝나야 한다
PER_MINUTE = 30  # 엔비디아 한도(보통 분당 40회)보다 낮게 스스로 막는다
KEEP = 200

RULES = """너는 비트코인 5분봉 모의매매의 판단 담당이다. 현물 매수만 가능하고 공매도는 없다.
주어진 자료만 근거로 판단하고, 자료에 없는 뉴스나 가격은 지어내지 마라.
왕복 비용을 넘는 움직임이 기대될 때만 매수가 이익이다. 잦은 매매는 비용 때문에 손해다. 확신이 없으면 HOLD다.
설명 없이 JSON 하나로만 답하라: {"action": "BUY|SELL|HOLD", "confidence": 0~100 정수, "reason": "한국어 한두 문장"}"""
ENTRY = "방금 5분봉에 AL-BUY(Hull 상승 전환)가 떴다. 지금 매수하면 다음 SAT-SELL까지 보유한다. 살 만하면 BUY, 아니면 HOLD로 답하라."
FREE = "지금 봉에서 할 일을 정하라. 보유 중이 아니면 BUY나 HOLD, 보유 중이면 SELL이나 HOLD로 답하라."
ANALYST = """너는 비트코인 차트를 풀어 설명하는 도우미다. 한국어로, 투자를 처음 하는 사람도 알 수 있는 쉬운 말로 쓴다.
주어진 자료만 근거로 하고, 자료에 없는 뉴스나 숫자는 지어내지 마라. 모르면 모른다고 말한다.
수익을 약속하거나 개인에게 맞춘 투자 조언을 하지 말고, 오를 근거와 내릴 근거를 함께 말한다. 표와 마크다운 기호는 쓰지 않는다."""
REPORT = "지금 차트를 분석하라. 순서: 한 줄 요약, 5분봉·1시간봉·일봉의 흐름, 눈여겨볼 가격대(위와 아래), 오를 근거, 내릴 근거. 전체 12문장 이내."


class AiError(Exception):
    def __init__(self, message, auth=False):
        super().__init__(message)
        self.auth = auth


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a):  # 키가 다른 서버로 따라가지 않게 한다
        return None


OPENER = urllib.request.build_opener(NoRedirect)


def http(path, body=None, key=None, timeout=20):
    headers = {"Accept": "application/json", "User-Agent": "hullbot/1.0"}
    if key:
        headers["Authorization"] = f"Bearer {key}"
    if body is not None:
        body, headers["Content-Type"] = json.dumps(body).encode(), "application/json"
    with OPENER.open(urllib.request.Request(URL + path, body, headers), timeout=timeout) as r:
        return json.load(r)


def explain(e):
    """오류를 사용자가 알아들을 말로 바꾼다. 서버가 보낸 본문은 옮기지 않는다."""
    if isinstance(e, AiError):
        return e
    if isinstance(e, urllib.error.HTTPError):
        return {
            401: AiError("API 키가 맞지 않습니다. 앞뒤가 잘리지 않았는지 확인하세요", auth=True),
            403: AiError("이 키로는 사용 권한이 없습니다. 엔비디아 사이트에서 휴대폰 인증을 마쳤는지 확인하세요", auth=True),
            404: AiError("이 모델은 지금 무료로 제공되지 않습니다"),
            429: AiError("엔비디아의 1분 사용 한도를 넘었습니다"),
        }.get(e.code, AiError(f"엔비디아 서버 오류 {e.code}"))
    if isinstance(e, TimeoutError) or isinstance(getattr(e, "reason", None), TimeoutError):
        return AiError("답이 너무 늦습니다")
    return AiError(f"연결 실패 ({type(e).__name__})")


def parse(text):
    """AI 답에서 판단 JSON을 꺼낸다. 형식이 조금이라도 다르면 판단으로 쓰지 않는다."""
    for m in reversed(list(re.finditer(r"\{[^{}]*\}", text))):
        try:
            d = json.loads(m.group())
        except ValueError:
            continue
        action, sure = d.get("action"), d.get("confidence")
        if action in ("BUY", "SELL", "HOLD") and isinstance(sure, (int, float)) and not isinstance(sure, bool) and 0 <= sure <= 100:
            return {"action": action, "confidence": round(sure), "reason": str(d.get("reason", ""))[:300]}
    raise AiError("AI 답의 형식이 맞지 않습니다")


def brief(frames, cost, holding=False, entry=None):
    """AI에게 보낼 시장 자료. 모두 마감된 봉이다."""
    bars, hourly, daily = frames
    big = [(b, signals(b)[0]) for b in (hourly, daily)]
    sig, trend, cols = learn.table(bars, *big)
    way = {1: "상승", -1: "하락", 0: "미정"}
    stamp = lambda ms, f="%m-%d %H:%M": time.strftime(f, time.localtime(ms / 1000))
    out = [f"자산 비트코인(달러). 기준 시각 {stamp(bars[-1][0] + MIN5, '%Y-%m-%d %H:%M')}, 현재가 {bars[-1][4]:.1f}",
           f"Hull 추세: 5분봉 {way[trend[-1]]}, 1시간봉 {way[big[0][1][-1]]}, 일봉 {way[big[1][1][-1]]}",
           f"왕복 비용 {cost * 100:.2f}%"]
    if holding:
        out.append("보유 중" + (f", 매수 뒤 {(bars[-1][4] / entry - 1) * 100:+.2f}%" if entry else ""))
    else:
        out.append("보유 없음")
    done = learn.trades(bars, sig, cols)
    if done:
        r = [x[1] * 100 for x in done]
        out.append(f"최근 {len(bars) * 5 // 60}시간 동안 AL-BUY에 사서 SAT-SELL에 팔았다면: {len(r)}회, 비용 전 평균 {sum(r) / len(r):+.3f}%, "
                   f"비용을 넘은 매매 {sum(x > cost * 100 for x in r)}회")
    marks = [f"{stamp(b[0])} {'AL-BUY' if s > 0 else 'SAT-SELL'} {b[4]:.0f}" for b, s in zip(bars, sig) if s][-6:]
    out.append("최근 표시: " + (", ".join(marks) or "없음"))
    out.append("5분봉 지표(하이킨아시): " + ", ".join(
        f"{name} {cols[k][-1]:.3g}" for k, name in learn.NAMES.items() if k not in ("h1", "d1") and not isnan(cols[k][-1])))
    out.append("(볼린저 200/2, 안 위치 0=하단 1=상단, 거리·기울기·폭은 %, UT Bot과 고점·저점은 1=상승 -1=하락, 거래량은 50봉 평균의 배수)")
    for name, b, n, f in (("5분봉", bars, 48, "%d일 %H:%M"), ("1시간봉", hourly, 36, "%d일 %H시"), ("일봉", daily, 30, "%m-%d")):
        out.append(f"{name} 최근 {n}개 (시각 시가 고가 저가 종가 거래량):")
        out += [f"{stamp(x[0], f)} {x[1]:.0f} {x[2]:.0f} {x[3]:.0f} {x[4]:.0f} {x[5]:.1f}" for x in b[-n:]]
    return "\n".join(out)


class AI:
    def __init__(self, cfg, folder=config.ROOT, http=http, clock=time.monotonic):
        self.cfg, self.env, self.http, self.clock = cfg, folder / ".env", http, clock
        self.calls, self.lock = deque(), threading.Lock()
        self.error, self.last, self.listed = "", None, (0.0, None)

    @property
    def key(self):
        return config.read_env(self.env).get("NVIDIA_API_KEY", "")

    def status(self):
        return {"has_key": bool(self.key), "error": self.error, "last": self.last}

    def models(self):
        """화면에 보여 줄 모델 목록. 지금 엔비디아 서버에 올라와 있는지도 함께 준다(키 불필요)."""
        at, names = self.listed
        if names is None or self.clock() - at > 3600:
            try:
                names = {m["id"] for m in self.http("models")["data"]}
                self.listed = (self.clock(), names)
            except Exception:
                names = names or None
        return [{"id": i, "name": n, "score": s, "listed": names is None or i in names} for i, n, s in MODELS]

    def _call(self, model, messages, timeout, key):
        with self.lock:
            now = self.clock()
            while self.calls and now - self.calls[0] > 60:
                self.calls.popleft()
            if len(self.calls) >= PER_MINUTE:
                raise AiError("1분 사용 한도에 가까워 잠시 쉽니다")
            self.calls.append(now)
        body = {"model": model, "messages": messages, "max_tokens": 16384, "stream": False}
        if model.startswith("moonshotai/"):
            body["reasoning_effort"] = self.cfg["ai_effort"]
        r = self.http("chat/completions", body, key, timeout)
        text = r["choices"][0]["message"].get("content") or ""
        text = re.sub(r"(?s)<think>.*?</think>", "", text).strip()
        if not text:
            raise AiError("AI가 빈 답을 보냈습니다")
        return text

    def ask(self, messages, read=lambda text: text, key=None):
        """고른 모델에 묻고, 답이 없거나 형식이 틀리면 다음 순위 모델 두 개까지 묻는다. (답, 모델, 걸린 초)"""
        key = key or self.key
        if not key:
            raise AiError("엔비디아 API 키가 없습니다. 'AI 매매' 메뉴에서 넣어 주세요", auth=True)
        first = self.cfg["ai_model"]
        order = [first] + [m["id"] for m in self.models() if m["listed"] and m["id"] != first][:2]
        begin, errors = self.clock(), []
        for i, model in enumerate(order):
            left = DEADLINE - (self.clock() - begin)
            if left < 10:
                break
            t = self.clock()
            try:
                answer = read(self._call(model, messages, min(left, NEXT_WAIT if i else FIRST_WAIT), key))
            except Exception as e:
                err = explain(e)
                errors.append(f"{model.split('/')[-1]}: {err}")
                if err.auth:
                    self.error = str(err)
                    raise err from None
                continue
            secs = round(self.clock() - t, 1)
            self.error, self.last = "", {"model": model, "secs": secs, "at": int(time.time() * 1000), "skipped": errors}
            return answer, model, secs
        self.error = " / ".join(errors)
        raise AiError(self.error)

    def connect(self, key):
        """키를 실제로 한 번 써 본 뒤 맞을 때만 저장한다."""
        key = str(key or "").strip()
        if not re.fullmatch(r"nvapi-[\w-]{20,200}", key, re.ASCII):
            raise AiError("nvapi- 로 시작하는 키 전체를 붙여 넣어 주세요")
        _, model, secs = self.ask([{"role": "user", "content": "한국어로 '연결됨'이라고만 답해."}], key=key)
        config.write_env("NVIDIA_API_KEY", key, self.env)
        return model, secs

    def forget(self):
        config.write_env("NVIDIA_API_KEY", None, self.env)
        self.error, self.last = "", None

    def decide(self, frames, kind, cost, holding=False, entry=None):
        text = f"{brief(frames, cost, holding, entry)}\n\n{ENTRY if kind == 'entry' else FREE}"
        d, model, secs = self.ask([{"role": "system", "content": RULES}, {"role": "user", "content": text}], parse)
        return {**d, "model": model, "secs": secs}

    def explain_chart(self, frames, cost, question=None, history=()):
        """차트 분석이나 질문 답변. 읽기 전용이며 매매에는 쓰지 않는다."""
        msgs = [{"role": "system", "content": f"{ANALYST}\n\n[지금 시장 자료]\n{brief(frames, cost)}"}]
        for h in list(history)[-6:]:
            if isinstance(h, dict) and h.get("role") in ("user", "assistant"):
                msgs.append({"role": h["role"], "content": str(h.get("content", ""))[:2000]})
        text, model, secs = self.ask(msgs + [{"role": "user", "content": question or REPORT}])
        return {"text": text[:8000], "model": model, "secs": secs}
