"""실시간 매매 루프. 매매 기준 봉(1시간봉 또는 5분봉)이 마감될 때마다 한 번 판단한다."""
import csv
import json
import logging
import os
import socket
import time
from datetime import datetime
from logging.handlers import RotatingFileHandler
from pathlib import Path

from . import learn
from .ai import AI, KEEP, AiError
from .broker import BybitBroker, NothingToSell, PaperBroker, Rejected
from .config import AI_STRATEGIES, ROOT, api_keys
from .data import DAY, HOUR, MIN5, bybit_klines, closed_only, http_json
from .strategy import evaluate, plan, signals
from .usd import INDEX

log = logging.getLogger("hullbot")
MODE_KO = {"paper": "모의매매", "demo": "Bybit 데모", "live": "실거래"}


def kst(ms):
    return datetime.fromtimestamp(ms / 1000).strftime("%m-%d %H:%M")


def closed_bars(symbol, frames):
    """마감된 봉들. 방금 마감된 봉이 아직 안 왔으면 예외를 내서 다시 시도하게 한다."""
    now = http_json("https://api.bybit.com/v5/market/time")["time"]
    out = []
    for name, step in frames:
        bars = closed_only(bybit_klines(symbol, "spot", name), step, now)
        if bars[-1][0] != now // step * step - step:
            raise RuntimeError("최신 마감 봉이 아직 도착하지 않음")
        if any(b[0] - a[0] != step for a, b in zip(bars, bars[1:])):
            raise RuntimeError("시세에 빠진 봉이 있음")
        out.append(bars)
    return out


def market_data(symbol, source="bybit"):
    """마감된 1시간봉과 일봉"""
    if source == "usd":
        return [INDEX.closed(s) for s in (HOUR, DAY)]
    return closed_bars(symbol, (("60", HOUR), ("D", DAY)))


def market_data_5m(symbol, source="bybit"):
    """마감된 5분봉, 1시간봉, 일봉"""
    if source == "usd":
        return [INDEX.closed(s) for s in (MIN5, HOUR, DAY)]
    return closed_bars(symbol, (("5", MIN5), ("60", HOUR), ("D", DAY)))


class Bot:
    def __init__(self, cfg, broker=None, folder=ROOT, data=None, data_5m=None, ai=None):
        self.cfg = cfg
        self.ai = ai or AI(cfg, Path(folder))
        self.data = data or (lambda symbol: market_data(symbol, cfg["signals"]))
        self.data_5m = data_5m or (lambda symbol: market_data_5m(symbol, cfg["signals"]))
        self.state_path = Path(folder) / "state" / f"{cfg['mode']}.json"
        self.trades_path = Path(folder) / "logs" / f"trades-{cfg['mode']}.csv"
        self.decisions_path = Path(folder) / "logs" / f"decisions-{cfg['mode']}.jsonl"
        for p in (self.state_path, self.trades_path):
            p.parent.mkdir(parents=True, exist_ok=True)
        self.state = {"symbol": cfg["symbol"], "last_bar": None, "qty": 0.0, "cost_usdt": 0.0,
                      "realized_pnl": 0.0, "paper_cash": cfg["paper_balance_usdt"],
                      "start_balance": cfg["paper_balance_usdt"], "pending": None, "attempt": 0}
        if self.state_path.exists():
            self.state.update(json.loads(self.state_path.read_text(encoding="utf-8")))
        if self.state["symbol"] != cfg["symbol"]:
            raise ValueError(f"상태 파일은 {self.state['symbol']}용입니다. 포지션을 정리하고 {self.state_path}를 옮긴 뒤 시작하세요")
        self.verdicts_path = Path(folder) / "state" / f"ai-{cfg['mode']}.json"
        self.verdicts = json.loads(self.verdicts_path.read_text(encoding="utf-8")) if self.verdicts_path.exists() else []
        self.asked = None  # 이번 봉에 대한 AI의 답
        self.view = None  # 화면 표시용 최근 판단 상황
        self.broker = broker or (PaperBroker(cfg) if cfg["mode"] == "paper" else BybitBroker(cfg, *api_keys()))

    def save(self):
        self._write(self.state_path, self.state)

    @staticmethod
    def _write(path, data):
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, path)

    @property
    def uses_ai(self):
        return self.cfg["strategy"] in AI_STRATEGIES

    def consult(self):
        """AI 규칙이면 새로 마감된 봉에 대해 AI에게 묻는다. 몇 분 걸릴 수 있어 step과 따로, 잠금 밖에서 부른다."""
        s, cfg, rule = self.state, self.cfg, self.cfg["strategy"]
        if not self.uses_ai or s["pending"] or s["last_bar"] is None or s.get("step", HOUR) != self.step_ms:
            return
        frames = bars, hourly, daily = self.data_5m(cfg["symbol"])
        self._grade(bars)
        newest, holding = bars[-1][0], s["qty"] > 0
        if newest <= s["last_bar"] or (self.asked and (self.asked["bar"], self.asked["rule"]) == (newest, rule)):
            return
        if not holding and s["realized_pnl"] <= -cfg["max_loss_usdt"]:
            return
        kind = "entry" if rule == "5m+ai" else "free"
        if kind == "entry" and plan(bars, signals(bars, cfg["hull_length"], cfg["heikin_ashi"])[1], [0] * len(bars),
                                    holding, s["last_bar"], False, self.max_age)[0] != "buy":
            return
        cost = 2 * (cfg["fee_rate"] + cfg["slippage_rate"])
        asked = {"bar": newest, "rule": rule, "holding": holding, "action": None, "error": ""}
        try:
            asked.update(self.ai.decide(frames, kind, cost, holding, s.get("entry_ref")))
            log.info("AI 판단 %s (%s, %.0f초, 확신 %d)", asked["action"], asked["model"], asked["secs"], asked["confidence"])
        except AiError as e:
            asked["error"] = str(e)
            log.warning("AI 답 없음: %s", e)
        self.asked = asked
        self.verdicts = (self.verdicts + [{**asked, "price": bars[-1][4], "after": None}])[-KEEP:]
        self._write(self.verdicts_path, self.verdicts)

    def _grade(self, bars):
        """1시간이 지난 AI 판단에 그 뒤의 실제 가격 변화를 적어 둔다."""
        at, changed = {b[0]: b[4] for b in bars}, False
        for v in self.verdicts:
            if v["after"] is None and v["bar"] + HOUR in at:
                v["after"], changed = at[v["bar"] + HOUR] / v["price"] - 1, True
        if changed:
            self._write(self.verdicts_path, self.verdicts)

    def _with_ai(self, action, why, newest):
        """표시에 따른 결정을 AI의 답으로 바꾼다. AI가 답하지 못하면 사지 않고, 매도는 SAT-SELL을 따른다."""
        holding = self.state["qty"] > 0
        a = self.asked if self.asked and self.asked["bar"] == newest and self.asked["holding"] == holding \
            and self.asked["rule"] == self.cfg["strategy"] else None
        answer = a and a["action"]
        if self.cfg["strategy"] == "5m+ai":
            if action != "buy":
                return action, why
            if not answer:
                return None, "AL-BUY가 떴지만 AI 답을 받지 못해 매수하지 않음"
            return ("buy", "AL-BUY, AI 찬성") if answer == "BUY" else (None, "AL-BUY가 떴지만 AI가 반대해 매수하지 않음")
        if holding and not answer:
            return ("sell", "SAT-SELL (AI 답 없음)") if action == "sell" else (None, "")
        if holding and answer == "SELL":
            return "sell", "AI 매도"
        if not holding and answer == "BUY":
            return "buy", "AI 매수"
        return None, "" if answer or holding else "AI 답을 받지 못해 쉬는 중"

    @property
    def step_ms(self):
        """매매 기준 봉의 길이"""
        return MIN5 if self.cfg["strategy"].startswith("5m") else HOUR

    @property
    def frame(self):
        return "5분봉" if self.step_ms == MIN5 else "1시간봉"

    @property
    def max_age(self):
        """이만큼의 봉이 지난 매수 표시는 따르지 않는다"""
        return 2 if self.step_ms == MIN5 else self.cfg["max_signal_age_hours"]

    def _read(self):
        """시세를 받아 (봉, 신호, 일봉 추세, 보조선 때문에 거른 매수 표시의 이유)를 돌려주고 화면용 상황을 갱신한다."""
        cfg = self.cfg
        if self.step_ms == HOUR:
            bars, daily = self.data(cfg["symbol"])
            sig, day = evaluate(bars, daily, cfg["strategy"], cfg["hull_length"], cfg["heikin_ashi"])
            self.view = {"bar": bars[-1][0], "close": bars[-1][4], "day": day[-1],
                         "hour": signals(bars, cfg["hull_length"], cfg["heikin_ashi"])[0][-1]}
            return bars, sig, day, {}
        bars, hourly, daily = self.data_5m(cfg["symbol"])
        big = [(b, signals(b, cfg["hull_length"], cfg["heikin_ashi"])[0]) for b in (hourly, daily)]
        sig, trend, cols = learn.table(bars, *big, cfg["hull_length"], cfg["heikin_ashi"])
        self.view = {"bar": bars[-1][0], "close": bars[-1][4], "day": cols["d1"][-1], "hour": cols["h1"][-1],
                     "m5": trend[-1]}
        model, skipped = learn.load(), {}
        at = lambda i: {k: v[i] for k, v in cols.items()}
        if cfg["strategy"] == "5m+lines":
            if not model:
                raise RuntimeError("학습 결과가 없습니다. 'python -m hullbot learn'을 먼저 실행하세요")
            for i, x in enumerate(sig):
                if x == 1:
                    p = learn.score(model, at(i))
                    if p is None or p < model["cut"]:
                        sig[i] = 0
                        skipped[bars[i][0]] = "AL-BUY가 떴지만 보조선 점수가 낮아 매수하지 않음" + (
                            "" if p is None else f" ({p*100:+.3f}%, 기준 {model['cut']*100:+.3f}%: {learn.reasons(model, at(i))})")
        now = at(len(bars) - 1)
        if model and learn.score(model, now) is not None:
            self.view["lines"] = {"score": learn.score(model, now), "cut": model["cut"], "cost": model["cost"],
                                  "parts": [[learn.NAMES[k], v] for k, v in learn.parts(model, now).items()],
                                  "test": model["results"]["test"]}
        return bars, sig, cols["d1"], skipped

    def step(self, trade=True):
        """새로 마감된 봉이 있으면 판단하고 필요하면 주문한다. trade=False면 추세만 갱신한다."""
        s = self.state
        if trade and s["pending"]:
            self._execute(**s["pending"])
        bars, sig, day, skipped = self._read()
        newest = bars[-1][0]
        if not trade:
            return
        if s["last_bar"] is None:
            log.info("첫 실행: 이미 지나간 표시로는 매매하지 않고 다음 표시부터 따릅니다")
            s.update(step=self.step_ms, last_bar=newest)
            self._decision(newest, "준비", "첫 실행이라 다음 표시부터 따릅니다")
            return self.save()
        if s.get("step", HOUR) != self.step_ms:  # 기준 봉을 바꾸면 지나간 표시는 따르지 않는다
            s.update(step=self.step_ms, last_bar=newest)
            self._decision(newest, "준비", f"{self.frame}으로 바꿈. 다음 표시부터 따릅니다")
            return self.save()
        if newest <= s["last_bar"]:
            return
        action, why = plan(bars, sig, day, s["qty"] > 0, s["last_bar"],
                           self.cfg["strategy"] == "1h+1d", self.max_age)
        if self.uses_ai:
            action, why = self._with_ai(action, why, newest)
        if not action and not s["qty"]:
            why = next((w for t, w in reversed(skipped.items()) if t > s["last_bar"]), why)
        if action == "buy" and s["realized_pnl"] <= -self.cfg["max_loss_usdt"]:
            action, why = "blocked", f"누적 손실 {s['realized_pnl']:.2f} USDT가 한도에 도달해 매수하지 않음"
        self._decision(newest, {"buy": "매수", "sell": "매도", "stale": "건너뜀", "blocked": "매수 차단"}.get(action, "건너뜀" if why else "유지"),
                       why or ("보유 유지" if s["qty"] else "새 표시 없음"))
        if action == "buy":
            budget = min(self.cfg["order_usdt"], self.broker.buy_budget(s))
            self._execute("Buy", budget, newest, why)
        elif action == "sell":
            self._execute("Sell", s["qty"], newest, why)
        else:
            s["last_bar"] = newest
            self.save()

    def buy_now(self):
        """사용자가 직접 누른 매수. 금액과 손실 한도는 설정을 따르고, 매도는 평소 규칙대로 봇이 한다."""
        s = self.state
        if s["pending"] or s["last_bar"] is None:
            raise ValueError("아직 준비 중입니다. 잠시 뒤 다시 시도하세요")
        if s["qty"]:
            raise ValueError("이미 보유 중입니다")
        if s["realized_pnl"] <= -self.cfg["max_loss_usdt"]:
            raise ValueError("누적 손실이 한도에 닿아 매수할 수 없습니다")
        self._execute("Buy", min(self.cfg["order_usdt"], self.broker.buy_budget(s)), s["last_bar"], "직접 매수")
        if not s["qty"]:
            raise ValueError("매수 주문이 거절되었습니다")

    def sell_all(self):
        """사용자가 직접 누른 전량 매도. 다음 매수는 새 AL-BUY 표시부터다."""
        s = self.state
        if s["pending"]:
            raise ValueError("처리 중인 주문이 있습니다. 잠시 뒤 다시 시도하세요")
        if not s["qty"]:
            raise ValueError("보유 중인 코인이 없습니다")
        self._execute("Sell", s["qty"], s["last_bar"], "직접 매도")

    def _decision(self, bar, action, why):
        """판단 근거를 한 줄씩 남긴다."""
        v = self.view
        row = {"bar": bar, "step": self.step_ms, "close": v["close"], "hour": v["hour"], "day": v["day"],
               "action": action, "why": why, **({"m5": v["m5"]} if "m5" in v else {})}
        with open(self.decisions_path, "a", encoding="utf-8") as f:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")
        name = {1: "상승", -1: "하락", 0: "미정"}
        log.info("%s %s 마감 | 종가 %.1f | %s1시간봉 %s | 일봉 %s | %s: %s", kst(bar), self.frame, v["close"],
                 f"5분봉 {name[v['m5']]} | " if "m5" in v else "", name[v["hour"]], name[v["day"]], action, why)

    def _execute(self, side, amount, bar, why):
        """주문 의도를 먼저 저장하고 주문한다. 도중에 꺼져도 같은 주문번호로 이어져 중복 주문이 없다."""
        s = self.state
        link_id = f"hull-{bar // 1000}-{side}-{s['attempt']}"
        resumed = s["pending"] is not None
        s["pending"] = {"side": side, "amount": amount, "bar": bar, "why": why}
        self.save()
        try:
            fill = self.broker.lookup(link_id) if resumed else None
            late = time.time() * 1000 - (bar + self.step_ms) > (self.max_age + 1) * self.step_ms
            if resumed and not fill and side == "Buy" and late:
                log.warning("접수되지 않은 지난 매수 주문을 취소 처리했습니다")
                s["pending"] = None
                return self.save()
            fill = fill or self.broker.market(side, amount, link_id)
        except NothingToSell as e:
            log.error("지갑에 팔 코인이 없어 '보유 없음'으로 바꿉니다: %s", e)
            s.update(pending=None, qty=0.0, cost_usdt=0.0, last_bar=bar)
            return self.save()
        except Rejected as e:
            s["pending"] = None
            s["attempt"] += 1
            if side == "Buy":  # 놓친 매수는 포기하고 다음 표시를 기다린다. 매도는 될 때까지 다시 시도한다.
                s["last_bar"] = bar
            self.save()
            log.error("%s 주문 거절: %s", side, e)
            if side == "Sell":
                raise
            return
        if side == "Buy":
            s["qty"], s["cost_usdt"], pnl = fill.qty, fill.usdt, 0.0
            s["paper_cash"] -= fill.usdt
            s["entry_ref"] = (self.view or {}).get("close")  # 신호 시세 기준 매수가(AI에게 손익률을 알려 줄 때 쓴다)
        else:
            sold = min(1.0, fill.qty / s["qty"])
            pnl = fill.usdt - s["cost_usdt"] * sold
            left = s["qty"] - fill.qty
            dust = left * fill.price < 5  # 최소 주문 금액 미만은 매도가 끝난 것으로 본다
            s["qty"], s["cost_usdt"] = (0.0, 0.0) if dust else (left, s["cost_usdt"] * (1 - sold))
            s["realized_pnl"] += pnl
            s["paper_cash"] += fill.usdt
        s["pending"] = None
        s["attempt"] += 1
        if side == "Buy" or not s["qty"]:
            s["last_bar"] = bar
        self.save()
        self._record(side, fill, pnl, why)
        if side == "Sell" and s["qty"]:
            raise RuntimeError(f"일부만 매도됨, 남은 수량 {s['qty']:.6f}")

    def _record(self, side, fill, pnl, why):
        log.info("%s 체결 %.6f @ %.2f (%.2f USDT) 손익 %+.2f, 누적 %+.2f", "매수" if side == "Buy" else "매도",
                 fill.qty, fill.price, fill.usdt, pnl, self.state["realized_pnl"])
        new = not self.trades_path.exists()
        with open(self.trades_path, "a", newline="", encoding="utf-8-sig" if new else "utf-8") as f:
            w = csv.writer(f)
            if new:
                w.writerow(["시각", "구분", "수량", "가격", "USDT", "손익", "누적손익", "이유"])
            w.writerow([datetime.now().isoformat(" ", "seconds"), side, f"{fill.qty:.8f}", f"{fill.price:.2f}",
                        f"{fill.usdt:.4f}", f"{pnl:.4f}", f"{self.state['realized_pnl']:.4f}", why])


def setup_logging(mode):
    (ROOT / "logs").mkdir(exist_ok=True)
    fmt = logging.Formatter("%(asctime)s %(levelname)s %(message)s", "%Y-%m-%d %H:%M:%S")
    for h in (logging.StreamHandler(),
              RotatingFileHandler(ROOT / "logs" / f"bot-{mode}.log", maxBytes=2_000_000, backupCount=3, encoding="utf-8")):
        h.setFormatter(fmt)
        log.addHandler(h)
    log.setLevel(logging.INFO)


def single_instance(mode):
    """같은 모드의 봇이 둘 이상 돌면 중복 매매가 되므로 막는다. 돌려준 소켓을 계속 들고 있어야 한다."""
    lock = socket.socket()
    try:
        lock.bind(("127.0.0.1", 47810 + ["paper", "demo", "live"].index(mode)))
    except OSError:
        raise SystemExit("같은 모드의 봇이 이미 실행 중입니다")
    return lock


def seconds_to_next_check(step=HOUR):
    return step / 1000 - time.time() % (step / 1000) + 5  # 다음 봉 마감 5초 뒤


def run(cfg, once=False):
    setup_logging(cfg["mode"])
    lock = single_instance(cfg["mode"])  # noqa: F841
    bot = Bot(cfg)
    log.info("시작: %s, %s, 전략 %s, 1회 매수 %s USDT", MODE_KO[cfg["mode"]], cfg["symbol"], cfg["strategy"], cfg["order_usdt"])
    while True:
        try:
            bot.consult()
            bot.step()
            if once:
                return
            wait = seconds_to_next_check(bot.step_ms)
        except Exception as e:  # 무인 실행이므로 어떤 오류에도 멈추지 않고 재시도한다
            log.warning("30초 뒤 재시도: %s: %s", type(e).__name__, e)
            if once:
                raise SystemExit(1)
            wait = 30
        time.sleep(wait)
