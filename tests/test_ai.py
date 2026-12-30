import json
import tempfile
import time
import unittest
import urllib.error
from pathlib import Path

from hullbot import ai, config
from hullbot.ai import AI, AiError
from hullbot.bot import Bot
from hullbot.broker import PaperBroker
from hullbot.data import DAY, HOUR, MIN5
from hullbot.server import Engine
from tests.test_server import WebServer

KEY = "nvapi-" + "a" * 40
NOW = 1_798_372_800_000


def answer(text):
    return {"choices": [{"message": {"content": text}}]}


def verdict(action):
    return answer(json.dumps({"action": action, "confidence": 70, "reason": "비밀 이유"}))


def frames(last_flip=1):
    """마지막 봉에서 Hull이 막 바뀌는 5분봉과, 평범한 1시간봉·일봉"""
    def bars(step, prices):
        t0 = NOW - len(prices) * step
        return [(t0 + i * step, p, p + 3, p - 3, p, 1.0) for i, p in enumerate(prices)]
    from hullbot.strategy import signals
    down = [50_000 - 5 * i * last_flip for i in range(400)]
    prices = list(down)
    while True:  # 방향을 되돌려 신호가 마지막 봉에 뜰 때까지 늘린다
        prices.append(prices[-1] + 40 * last_flip)
        b = bars(MIN5, prices)
        if signals(b)[1][-1] == last_flip:
            return b, bars(HOUR, [50_000 + i for i in range(300)]), bars(DAY, [50_000 + i for i in range(300)])


class FakeAPI:
    """replies가 하나면 모두 같은 답을, 여럿이면 모델 순위대로 다른 답을 준다. 함수면 불러서 답을 얻는다."""
    def __init__(self, *replies):
        self.replies, self.sent = list(replies), []

    def __call__(self, path, body=None, key=None, timeout=20):
        if path == "models":
            return {"data": [{"id": m[0]} for m in ai.MODELS]}
        self.sent.append((body, key, timeout))
        rank = next((i for i, m in enumerate(ai.MODELS) if m[0] == body["model"]), 0)
        r = self.replies[min(rank, len(self.replies) - 1)]
        r = r() if callable(r) else r
        if isinstance(r, Exception):
            raise r
        return r


def http_error(code):
    return urllib.error.HTTPError("https://x", code, "x", {}, None)


class Client(unittest.TestCase):
    def make(self, *replies, key=KEY):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.folder, self.api = Path(d.name), FakeAPI(*replies)
        if key:
            config.write_env("NVIDIA_API_KEY", key, self.folder / ".env")
        return AI(dict(config.DEFAULTS), self.folder, http=self.api)

    def test_only_exact_answers_count(self):
        self.assertEqual(ai.parse('생각 {"a":1} 끝 ```json\n{"action":"BUY","confidence":61.4,"reason":"상승"}```')["confidence"], 61)
        for bad in ("BUY", '{"action":"buy","confidence":50}', '{"action":"BUY"}', '{"action":"BUY","confidence":"90"}',
                    '{"action":"BUY","confidence":900}', '{"action":"BUY","confidence":true}'):
            with self.assertRaises(AiError, msg=bad):
                ai.parse(bad)

    def test_next_model_takes_over(self):
        x = self.make(http_error(404), answer("말뿐인 답"), verdict("HOLD"), verdict("BUY"))
        d = x.decide(frames(), "entry", 0.0024)
        self.assertEqual((d["action"], d["model"]), ("HOLD", ai.MODELS[2][0]))
        self.assertEqual(len(x.last["skipped"]), 2)
        self.assertEqual({b["model"]: "reasoning_effort" in b for b, _, _ in self.api.sent},
                         {m[0]: not i for i, m in enumerate(ai.MODELS) if m[2] >= ai.TRADE_SCORE})

    def test_better_model_wins_within_the_grace_time(self):
        slow = lambda: time.sleep(0.3) or verdict("BUY")
        self.assertEqual(self.make(slow, verdict("HOLD")).decide(frames(), "entry", 0.0024)["action"], "BUY")
        x = self.make(slow, verdict("HOLD"))
        self.assertEqual(x.ask([], ai.parse, grace=0.05)[0]["action"], "HOLD")

    def test_slow_model_gets_less_time_until_it_recovers(self):
        wait = [0.4]
        x = self.make(lambda: time.sleep(wait[0]) or verdict("BUY"), verdict("HOLD"))
        ask = lambda: x.ask([], ai.parse, grace=0.1)[0]["action"]
        self.assertEqual((ask(), x.slow), ("HOLD", {ai.MODELS[0][0]}))
        time.sleep(0.5)  # 뒤늦게 온 답으로 회복한다
        self.assertEqual(x.slow, set())
        wait[0] = 0
        self.assertEqual(ask(), "BUY")

    def test_busy_server_is_asked_again(self):
        busy = [http_error(529), http_error(503)]
        x = self.make(lambda: busy.pop() if busy else verdict("BUY"), http_error(404))
        x.retry_wait = 0
        self.assertEqual(x.decide(frames(), "entry", 0.0024)["action"], "BUY")

    def test_busy_server_does_not_lose_a_good_key(self):
        for reply in (http_error(529), TimeoutError(), answer("")):
            x = self.make(reply, key=None)
            x.connect(KEY)
            self.assertEqual(x.key, KEY)

    def test_model_check(self):
        rows = self.make(answer("네"), http_error(529)).check()
        self.assertEqual([bool(r["error"]) for r in rows], [False] + [True] * (len(ai.MODELS) - 1))

    def test_wrong_key_stops_at_once_and_is_not_saved(self):
        x = self.make(http_error(401), key=None)
        for bad in (KEY, "sk-123", KEY + "\nBYBIT_API_KEY=x"):
            with self.assertRaises(AiError):
                x.connect(bad)
        self.assertEqual((len(self.api.sent), x.key), (1, ""))

    def test_key_is_saved_beside_other_settings(self):
        x = self.make(answer("연결됨"), key=None)
        config.write_env("BYBIT_API_KEY", "keep", x.env)
        x.connect(f"  {KEY} ")
        self.assertEqual(config.read_env(x.env), {"BYBIT_API_KEY": "keep", "NVIDIA_API_KEY": KEY})
        x.forget()
        self.assertEqual(config.read_env(x.env), {"BYBIT_API_KEY": "keep"})

    def test_own_rate_limit(self):
        x = self.make(answer("네"))
        x.clock = lambda: 100.0
        for _ in range(ai.PER_MINUTE):
            x._call("m", [], 5, KEY)
        with self.assertRaises(AiError):
            x._call("m", [], 5, KEY)
        self.assertEqual(len(self.api.sent), ai.PER_MINUTE)

    def test_no_key_never_calls(self):
        x = self.make(answer("네"), key=None)
        with self.assertRaises(AiError):
            x.ask([])
        self.assertEqual(self.api.sent, [])

    def test_brief_has_no_account_amounts(self):
        text = ai.brief(frames(), 0.0024, True, 49_000)
        self.assertIn("보유 중", text)
        self.assertNotIn("USDT", text)
        self.assertNotIn("nan", text)

    def test_real_money_is_refused(self):
        for s in config.AI_STRATEGIES:
            with self.assertRaises(ValueError):
                config.validate({"mode": "live", "strategy": s})


class Trading(unittest.TestCase):
    def make(self, strategy, *replies, flip=1, hold=False):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        folder = Path(d.name)
        config.write_env("NVIDIA_API_KEY", KEY, folder / ".env")
        cfg = {**config.DEFAULTS, "strategy": strategy}
        self.api, self.data = FakeAPI(*replies), frames(flip)
        bot = Bot(cfg, PaperBroker(cfg, price=lambda s, side: 50000.0), folder, data_5m=lambda s: self.data,
                  ai=AI(cfg, folder, http=self.api))
        bot.ai.retry_wait = 0
        bot.state.update(last_bar=self.data[0][-2][0], step=MIN5)
        if hold:
            bot.state.update(qty=0.002, cost_usdt=100.0, paper_cash=900.0, entry_ref=50_000.0)
        return bot

    def go(self, bot):
        bot.consult()
        bot.step()
        return bot.state["qty"] > 0

    def test_ai_confirms_or_blocks_the_marker(self):
        self.assertTrue(self.go(self.make("5m+ai", verdict("BUY"))))
        self.assertFalse(self.go(self.make("5m+ai", verdict("HOLD"))))

    def test_no_answer_means_no_buy(self):
        for bad in (http_error(500), TimeoutError(), answer("")):
            bot = self.make("5m+ai", bad)
            self.assertFalse(self.go(bot))
            self.assertEqual(bot.state["last_bar"], self.data[0][-1][0])

    def test_answer_for_another_bar_is_not_used(self):
        bot = self.make("5m+ai", verdict("BUY"))
        bot.consult()
        bot.asked["bar"] -= MIN5
        bot.step()
        self.assertEqual(bot.state["qty"], 0)

    def test_marker_sell_never_waits_for_ai(self):
        bot = self.make("5m+ai", http_error(500), flip=-1, hold=True)
        self.assertFalse(self.go(bot))
        self.assertEqual(self.api.sent, [])

    def test_ai_alone(self):
        self.assertTrue(self.go(self.make("5m-ai", verdict("BUY"), flip=-1)))
        self.assertFalse(self.go(self.make("5m-ai", verdict("SELL"), hold=True)))
        self.assertTrue(self.go(self.make("5m-ai", verdict("HOLD"), flip=-1, hold=True)))
        self.assertFalse(self.go(self.make("5m-ai", http_error(500), flip=-1, hold=True)))  # 답이 없으면 SAT-SELL
        self.assertFalse(self.go(self.make("5m-ai", verdict("SELL"))))  # 없는 코인은 팔지 않는다

    def test_loss_limit_comes_first(self):
        bot = self.make("5m-ai", verdict("BUY"))
        bot.state["realized_pnl"] = -30.0
        self.assertFalse(self.go(bot))
        self.assertEqual(self.api.sent, [])

    def test_one_question_per_bar_and_grading(self):
        bot = self.make("5m+ai", verdict("HOLD"))
        bot.consult()
        bot.consult()
        n = len(self.api.sent)
        bot.consult()
        self.assertEqual((len(self.api.sent), n <= len(ai.MODELS)), (n, True))
        b = self.data[0]
        more = [(b[-1][0] + (i + 1) * MIN5, *([b[-1][4] * 1.01] * 4), 1.0) for i in range(12)]
        self.data = (b + more, *self.data[1:])
        bot._grade(self.data[0])
        self.assertAlmostEqual(bot.verdicts[0]["after"], 0.01)


class Menu(WebServer):
    def setUp(self):
        super().setUp()
        self.engine.folder.joinpath("config.json").write_text("{}", encoding="utf-8")
        self.api = self.engine.bot.ai.http = FakeAPI(answer("분석 결과입니다"))
        self.engine.bot.data_5m = lambda s: frames()

    def test_menu(self):
        self.assertEqual(self.request("POST", "/api/settings", {"strategy": "5m+ai"})[0], 400)  # 키가 먼저
        self.assertEqual(self.request("POST", "/api/ai/key", {"key": KEY})[0], 200)
        code, s = self.request("GET", "/api/state")
        self.assertEqual((s["settings"]["strategy"], s["ai"]["has_key"]), ("5m+ai", True))
        self.assertNotIn(KEY, json.dumps(s))
        self.assertEqual(self.request("POST", "/api/ai/analyze", {})[1]["text"], "분석 결과입니다")
        self.assertEqual(self.request("POST", "/api/ai/chat", {"question": "지금 어때?", "history": [{"role": "system", "content": "x"}]})[0], 200)
        self.assertEqual([m["role"] for m in self.api.sent[-1][0]["messages"]], ["system", "user"])
        self.assertEqual(self.request("POST", "/api/ai/chat", {"question": " "})[0], 400)
        self.assertEqual(self.request("POST", "/api/ai/analyze", {}, Origin="https://evil.example")[0], 403)
        self.assertEqual(len(self.request("GET", "/api/ai/models")[1]), len(ai.MODELS))
        self.assertEqual(self.request("POST", "/api/ai/forget", {})[0], 200)
        s = self.request("GET", "/api/state")[1]
        self.assertEqual((s["settings"]["strategy"], s["ai"]["has_key"]), ("5m+lines", False))

    def test_slow_answer_does_not_block_selling(self):
        self.hold()
        self.engine.ai_busy.acquire()
        self.assertEqual(self.request("POST", "/api/sell", {})[0], 200)
        self.assertEqual(self.request("POST", "/api/ai/analyze", {})[0], 400)

    def test_public_page_has_no_ai_output(self):
        import http.client
        import threading
        from http.server import ThreadingHTTPServer
        from hullbot.server import viewer
        self.engine.bot.verdicts = [{"bar": NOW, "rule": "5m+ai", "holding": False, "action": "BUY", "reason": "비밀 이유", "price": 1.0, "after": None}]
        pub = ThreadingHTTPServer(("127.0.0.1", 0), viewer(self.engine))
        threading.Thread(target=pub.serve_forever, daemon=True).start()
        self.addCleanup(pub.server_close)
        self.addCleanup(pub.shutdown)
        for method, path, want in (("GET", "/api/state", 200), ("GET", "/js/ai.js", 200), ("GET", "/api/ai/models", 404), ("POST", "/api/ai/analyze", 403)):
            c = http.client.HTTPConnection("127.0.0.1", pub.server_port, timeout=5)
            c.request(method, path, "{}" if method == "POST" else None, {"Content-Type": "application/json"})
            r = c.getresponse()
            data = r.read().decode()
            self.assertEqual(r.status, want, path)
            self.assertNotIn("비밀 이유", data)
            c.close()


for name in [n for n in dir(WebServer) if n.startswith("test_")]:
    setattr(Menu, name, None)  # 물려받은 서버 테스트가 두 번 돌지 않게 한다
del WebServer

if __name__ == "__main__":
    unittest.main()
