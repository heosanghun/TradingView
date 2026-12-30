"""자체 트레이딩뷰 서버: 차트 화면(web/)과 자동매매 엔진을 한 프로그램으로 돌린다.

매매는 항상 내장 모의 거래소에서 체결한다. 거래소 계정이나 API 키를 쓰지 않는다.
조작 화면은 이 PC(127.0.0.1)에서만 접속할 수 있다. 외부 공개용으로는 조작 기능이 아예 없는
보기 전용 창구(viewer, 포트+1)를 따로 열고, 터널은 이 창구에만 연결한다.
"""
import csv
import json
import logging
import mimetypes
import threading
import time
import urllib.parse
import webbrowser
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from . import config
from .ai import AiError
from .bot import Bot, seconds_to_next_check, setup_logging, single_instance
from .broker import last_price
from .data import MIN5, http_json
from .usd import INDEX

log = logging.getLogger("hullbot")
WEB = config.ROOT / "web"
PUBLIC_FILES = {"/", "/index.html", "/styles.css", "/app.ico", "/js/ai.js", "/js/app.js", "/js/bot.js", "/js/data.js", "/js/drawings.js",
                "/js/indicators.js", "/vendor/lightweight-charts.standalone.production.js"}
EDITABLE = ("strategy", "order_usdt", "max_loss_usdt", "ai_model", "ai_effort")


def tail(path, n):
    if not path.exists():
        return []
    with open(path, encoding="utf-8-sig") as f:
        return list(deque(f, n))


class Engine:
    """봇을 배경에서 돌리고 화면의 요청을 처리한다."""
    def __init__(self, cfg, bot=None, price=last_price, folder=config.ROOT, index=INDEX):
        self.index = index
        self.folder = Path(folder)
        self.bot = bot or Bot(cfg, folder=folder)
        self.bot.state.setdefault("enabled", True)
        self.price_of, self.price, self.price_at = price, None, 0.0
        self.lock, self.wake, self.error = threading.RLock(), threading.Event(), ""
        self.ai_busy = threading.Lock()

    def loop(self):
        while True:
            try:
                if self.bot.state["enabled"]:
                    self.bot.consult()  # 오래 걸릴 수 있어 잠그지 않는다. 그동안에도 직접 매도할 수 있다
                with self.lock:
                    self.bot.step(trade=self.bot.state["enabled"])
                self.error, wait = "", seconds_to_next_check(self.bot.step_ms)
            except Exception as e:  # 무인 실행이므로 멈추지 않고 재시도한다
                self.error, wait = f"{type(e).__name__}: {e}", 30
                log.warning("30초 뒤 재시도: %s", self.error)
            self.wake.wait(wait)
            self.wake.clear()

    def _price(self):
        if time.time() - self.price_at > 3:
            self.price_at = time.time()
            try:
                self.price = self.price_of(self.bot.cfg["symbol"])
            except Exception as e:
                log.debug("현재가 조회 실패: %s", e)
        return self.price or (self.bot.view or {}).get("close")

    def snapshot(self):
        s, cfg, price = dict(self.bot.state), self.bot.cfg, self._price()
        value = s["qty"] * price if s["qty"] and price else 0.0
        trades = [r for r in csv.reader(tail(self.bot.trades_path, 200)) if len(r) == 8 and r[0] != "시각"]
        return {
            "enabled": s["enabled"], "error": self.error, "symbol": cfg["symbol"], "price": price,
            "view": self.bot.view, "next_check": int((time.time() + seconds_to_next_check(self.bot.step_ms)) * 1000),
            "start_balance": s["start_balance"],
            "cash": s["paper_cash"], "qty": s["qty"], "cost": s["cost_usdt"], "value": value,
            "equity": s["paper_cash"] + value, "realized": s["realized_pnl"],
            "settings": {k: cfg[k] for k in EDITABLE},
            "trades": [{"time": r[0], "side": r[1], "qty": float(r[2]), "price": float(r[3]), "usdt": float(r[4]),
                        "pnl": float(r[5]), "why": r[7]} for r in trades],
            "decisions": self._decisions(), "signals": cfg["signals"], "index": self._index_price(),
            "ai": {**self.bot.ai.status(), "verdicts": self.bot.verdicts[-30:], "score": self._ai_score()},
            "public_url": "".join(tail(self.folder / "state" / "public_url.txt", 1)).strip(),
        }

    def _ai_score(self):
        """AI가 사자고 한 때와 사지 말자고 한 때의 1시간 뒤 평균 변화"""
        done = [v for v in self.bot.verdicts if v["after"] is not None and v["action"] and not v["holding"]]
        out = {}
        for name, rows in (("yes", [v for v in done if v["action"] == "BUY"]), ("no", [v for v in done if v["action"] != "BUY"])):
            out[name] = {"n": len(rows), "avg": sum(v["after"] for v in rows) / len(rows) if rows else None}
        return out

    def ai_command(self, name, body):
        """AI 메뉴의 요청. 답이 늦을 수 있어 매매 잠금을 잡지 않고, 한 번에 하나만 처리한다."""
        if not self.ai_busy.acquire(blocking=False):
            raise ValueError("AI가 다른 답을 만드는 중입니다. 잠시 뒤 다시 시도하세요")
        try:
            ai, cfg = self.bot.ai, self.bot.cfg
            if name == "key":
                model, secs = ai.connect(body.get("key"))
                self.command("settings", {"strategy": "5m+ai"})
                return {"model": model, "secs": secs}
            if name == "forget":
                if self.bot.uses_ai:
                    self.command("settings", {"strategy": "5m+lines"})
                ai.forget()
                return {}
            if name == "check":
                return {"models": ai.check()}
            if name in ("analyze", "chat"):
                question = str(body.get("question") or "").strip()[:2000] if name == "chat" else None
                if question == "":
                    raise ValueError("질문을 입력하세요")
                history = body.get("history") if isinstance(body.get("history"), list) else []
                return ai.explain_chart(self.bot.data_5m(cfg["symbol"]), 2 * (cfg["fee_rate"] + cfg["slippage_rate"]), question, history)
            raise ValueError("알 수 없는 요청입니다")
        except AiError as e:
            raise ValueError(str(e)) from None
        finally:
            self.ai_busy.release()

    def _index_price(self):
        """차트(달러 시세)에 매수가 선을 맞춰 그리기 위한 현재 달러 가격"""
        if self.bot.cfg["signals"] != "usd" or not self.bot.view:
            return None
        try:
            return self.index.last()
        except Exception as e:
            log.debug("달러 시세 조회 실패: %s", e)
            return None

    def _decisions(self):
        """최근 판단부터. 5분마다 쌓이는 '유지'는 맨 위 하나만 보여 준다."""
        rows = [json.loads(x) for x in tail(self.bot.decisions_path, 600)][::-1]
        return [r for i, r in enumerate(rows) if not i or r["action"] != "유지" or r.get("step") != MIN5][:48]

    def command(self, name, body):
        with self.lock:
            if name == "toggle":
                self.bot.state["enabled"] = bool(body.get("enabled"))
                self.bot.save()
                log.info("자동매매 %s", "켜짐" if self.bot.state["enabled"] else "꺼짐")
                self.wake.set()
            elif name == "settings":
                changes = {k: body[k] for k in EDITABLE if k in body}
                if changes.get("strategy") in config.AI_STRATEGIES and not self.bot.ai.key:
                    raise ValueError("먼저 'AI 매매' 메뉴에서 엔비디아 API 키를 넣어 주세요")
                self.bot.cfg.update({k: v for k, v in config.save(changes, self.folder / "config.json").items()
                                     if k in EDITABLE})
                log.info("설정 변경: %s", changes)
                self.wake.set()
            elif name == "buy":
                self.bot.buy_now()
            elif name == "sell":
                self.bot.sell_all()
            elif name == "reset":
                self._reset(body.get("balance"))
            else:
                raise ValueError("알 수 없는 요청입니다")

    def _reset(self, balance):
        balance = config.validate({"paper_balance_usdt": balance})["paper_balance_usdt"]
        stamp = time.strftime("%Y%m%d-%H%M%S")
        for p in (self.bot.trades_path, self.bot.decisions_path):  # 지난 기록은 지우지 않고 이름만 바꿔 둔다
            if p.exists():
                p.rename(p.with_name(f"{p.stem}-{stamp}{p.suffix}"))
        self.bot.state.update(last_bar=None, qty=0.0, cost_usdt=0.0, realized_pnl=0.0, pending=None,
                              paper_cash=balance, start_balance=balance)
        self.bot.save()
        log.info("모의 계좌를 %.2f USDT로 초기화", balance)
        self.wake.set()


def handler(engine, port):
    hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def reply(self, code, body, kind="application/json; charset=utf-8"):
            if not isinstance(body, bytes):
                body = json.dumps(body, ensure_ascii=False).encode()
            self.send_response(code)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            self.wfile.write(body)

        def allowed(self):
            """다른 웹사이트가 이 서버에 몰래 요청하지 못하게 주소와 출처를 확인한다."""
            origin = self.headers.get("Origin")
            return self.headers.get("Host") in hosts and (origin is None or origin.removeprefix("http://") in hosts)

        def do_GET(self):
            if not self.allowed():
                return self.reply(403, {"error": "허용되지 않은 접속입니다"})
            path = self.path.split("?")[0]
            if path in ("/api/klines", "/api/day"):
                return self.send_index(path)
            if path == "/api/state":
                return self.reply(200, engine.snapshot())
            if path == "/api/ai/models":
                return self.reply(200, engine.bot.ai.models())
            self.send_file(path)

        def send_index(self, path):
            """달러 시세(BTCUSD). 차트가 쓴다."""
            try:
                q = dict(urllib.parse.parse_qsl(self.path.partition("?")[2]))
                self.reply(200, engine.index.day() if path == "/api/day" else
                           engine.index.klines(q.get("interval", "5m"), q.get("limit", 1000), q.get("end")))
            except ValueError as e:
                self.reply(400, {"error": str(e)})
            except Exception as e:
                self.reply(502, {"error": f"달러 시세를 받지 못했습니다: {e}"})

        def send_file(self, path):
            file = (WEB / (path.lstrip("/") or "index.html")).resolve()
            if not file.is_relative_to(WEB.resolve()) or not file.is_file():
                return self.reply(404, {"error": "없는 주소입니다"})
            kind = "text/javascript" if file.suffix == ".js" else mimetypes.guess_type(file.name)[0]
            self.reply(200, file.read_bytes(), f"{kind or 'application/octet-stream'}; charset=utf-8")

        def do_POST(self):
            size = int(self.headers.get("Content-Length") or 0)
            if not self.allowed() or self.headers.get("Content-Type") != "application/json" or size > 60_000:
                return self.reply(403, {"error": "허용되지 않은 요청입니다"})
            try:
                body = json.loads(self.rfile.read(size) or b"{}")
                if not self.path.startswith("/api/") or not isinstance(body, dict):
                    raise ValueError("잘못된 요청입니다")
                if self.path.startswith("/api/ai/"):
                    return self.reply(200, engine.ai_command(self.path.removeprefix("/api/ai/"), body))
                engine.command(self.path.removeprefix("/api/"), body)
                self.reply(200, engine.snapshot())
            except ValueError as e:
                self.reply(400, {"error": str(e)})
            except Exception as e:
                log.exception("요청 처리 실패")
                self.reply(500, {"error": f"{type(e).__name__}: {e}"})

    return Handler


def viewer(engine):
    """보기 전용 창구. 화면 파일과 현재 상태만 내주고, 그 밖의 요청은 처리하는 코드가 없다."""
    base = handler(engine, 0)

    class Viewer(base):
        timeout = 20  # 느린 접속이 자리를 오래 차지하지 못하게 한다

        def do_GET(self):
            path = self.path.split("?")[0]
            if path in ("/api/klines", "/api/day"):
                return self.send_index(path)
            if path == "/api/state":
                s = engine.snapshot()
                return self.reply(200, {**s, "readonly": True, "ai": None, "public_url": "", "error": "시세 연결 재시도 중" if s["error"] else ""})
            if path not in PUBLIC_FILES:
                return self.reply(404, {"error": "없는 주소입니다"})
            self.send_file(path)

        def do_POST(self):
            self.close_connection = True
            self.reply(403, {"error": "보기 전용 화면입니다"})

    return Viewer


def serve(cfg, port=8790, open_browser=True):
    cfg = {**cfg, "mode": "paper"}
    setup_logging("paper")
    url = f"http://127.0.0.1:{port}/"
    try:
        lock = single_instance("paper")  # noqa: F841
    except SystemExit:
        try:
            http_json(url + "api/state", retries=1)
        except Exception:
            raise SystemExit("모의매매 봇(start_bot.bat)이 이미 실행 중입니다. 그 창을 닫고 다시 실행하세요") from None
        if open_browser:
            webbrowser.open(url)
        raise SystemExit(f"이미 실행 중이라 화면만 다시 엽니다: {url}") from None
    engine = Engine(cfg)
    server = ThreadingHTTPServer(("127.0.0.1", port), handler(engine, port))
    server.daemon_threads = True
    threading.Thread(target=engine.loop, daemon=True).start()
    public = ThreadingHTTPServer(("127.0.0.1", port + 1), viewer(engine))
    public.daemon_threads = True
    threading.Thread(target=public.serve_forever, daemon=True).start()
    log.info("자체 트레이딩뷰: %s (끝내려면 Ctrl+C)", url)
    if open_browser:
        webbrowser.open(url)
    server.serve_forever()
