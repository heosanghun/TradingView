import http.client
import json
import logging
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path

from hullbot import config
from hullbot.bot import Bot
from hullbot.broker import PaperBroker
from hullbot.server import WEB, Engine, handler, viewer

logging.disable(logging.CRITICAL)


class WebServer(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        cfg = dict(config.DEFAULTS)
        bot = Bot(cfg, PaperBroker(cfg, price=lambda s, side: 50000.0), self.dir.name)
        self.engine = Engine(cfg, bot, price=lambda s: 50000.0, folder=self.dir.name)
        server = ThreadingHTTPServer(("127.0.0.1", 0), None)
        self.port = server.server_port
        server.RequestHandlerClass = handler(self.engine, self.port)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

    def request(self, method, path, body=None, **headers):
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        c.request(method, path, None if body is None else json.dumps(body),
                  {"Content-Type": "application/json", **{k.replace("_", "-"): v for k, v in headers.items()}})
        r = c.getresponse()
        data = r.read()
        c.close()
        return r.status, json.loads(data) if "json" in r.getheader("Content-Type") else data

    def hold(self):
        self.engine.bot.state.update(last_bar=1, qty=0.002, cost_usdt=90.0, paper_cash=910.0)
        self.engine.bot.save()

    def test_state_and_page(self):
        self.hold()
        code, s = self.request("GET", "/api/state")
        self.assertEqual(code, 200)
        self.assertAlmostEqual(s["equity"], 1010.0)
        self.assertEqual(self.request("GET", "/")[0], 200)

    def test_other_sites_cannot_control_it(self):
        for h in ({"Origin": "https://evil.example"}, {"Host": "evil.example"}, {"Content_Type": "text/plain"}):
            self.assertEqual(self.request("POST", "/api/toggle", {"enabled": False}, **h)[0], 403, h)
        self.assertEqual(self.request("GET", "/api/state", Host="evil.example")[0], 403)
        self.assertTrue(self.engine.bot.state["enabled"])

    def test_files_outside_web_are_hidden(self):
        for p in ("/../config.json", "/..%2f.env", "/../.env.example", "//C:/Windows/win.ini", "/js/../../config.json"):
            self.assertEqual(self.request("GET", p)[0], 404, p)

    def test_toggle_survives_restart(self):
        self.assertFalse(self.request("POST", "/api/toggle", {"enabled": False})[1]["enabled"])
        saved = json.loads((Path(self.dir.name) / "state" / "paper.json").read_text(encoding="utf-8"))
        self.assertFalse(saved["enabled"])

    def test_settings(self):
        code, s = self.request("POST", "/api/settings", {"strategy": "1d", "order_usdt": 250, "mode": "live"})
        self.assertEqual((code, s["settings"]["strategy"], s["settings"]["order_usdt"]), (200, "1d", 250))
        self.assertEqual(self.engine.bot.cfg["mode"], "paper")
        self.assertNotIn("live", (Path(self.dir.name) / "config.json").read_text(encoding="utf-8"))
        for bad in ({"order_usdt": -1}, {"order_usdt": "100"}, {"strategy": "x"}, {"max_loss_usdt": None}):
            self.assertEqual(self.request("POST", "/api/settings", bad)[0], 400, bad)

    def test_public_viewer_cannot_control(self):
        self.hold()
        server = ThreadingHTTPServer(("127.0.0.1", 0), viewer(self.engine))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.port = server.server_port
        code, s = self.request("GET", "/api/state", Host="x.trycloudflare.com")
        self.assertEqual((code, s["readonly"], s["qty"]), (200, True, 0.002))
        before = dict(self.engine.bot.state)
        for name in ("toggle", "settings", "buy", "sell", "reset"):
            self.assertEqual(self.request("POST", f"/api/{name}", {"enabled": False, "balance": 1})[0], 403, name)
        self.assertEqual(self.engine.bot.state, before)
        for p in ("/evidence/kr-tradingview-chart.png", "/../config.json", "/config.json", "/state/paper.json", "/.env"):
            self.assertEqual(self.request("GET", p)[0], 404, p)
        page = (WEB / "index.html").read_text(encoding="utf-8")
        for p in ("/", "/styles.css", "/js/app.js", "/vendor/lightweight-charts.standalone.production.js"):
            self.assertEqual(self.request("GET", p)[0], 200, p)
            self.assertTrue(p == "/" or p.lstrip("/") in page, p)

    def test_manual_buy(self):
        self.assertEqual(self.request("POST", "/api/buy", {})[0], 400)  # 첫 판단 전
        self.engine.bot.state["last_bar"] = 1
        code, s = self.request("POST", "/api/buy", {})
        self.assertEqual((code, s["cash"], s["trades"][0]["why"]), (200, 900.0, "직접 매수"))
        self.assertAlmostEqual(s["qty"], 100 / (50000 * 1.0002) * 0.999)
        self.assertEqual(self.request("POST", "/api/buy", {})[0], 400)  # 중복 매수 방지
        self.engine.bot.state.update(qty=0.0, realized_pnl=-30.0)
        self.assertEqual(self.request("POST", "/api/buy", {})[0], 400)  # 손실 한도

    def test_manual_sell_and_reset(self):
        self.assertEqual(self.request("POST", "/api/sell", {})[0], 400)
        self.hold()
        code, s = self.request("POST", "/api/sell", {})
        self.assertEqual((code, s["qty"], len(s["trades"])), (200, 0.0, 1))
        self.assertAlmostEqual(s["realized"], 0.002 * 50000 * 0.9998 * 0.999 - 90, places=4)
        code, s = self.request("POST", "/api/reset", {"balance": 5000})
        self.assertEqual((code, s["equity"], s["realized"], s["trades"]), (200, 5000, 0.0, []))
        self.assertEqual(len(list((Path(self.dir.name) / "logs").glob("trades-paper-*.csv"))), 1)


if __name__ == "__main__":
    unittest.main()
