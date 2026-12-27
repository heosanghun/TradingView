import logging
import tempfile
import time
import unittest
from pathlib import Path

from hullbot import config
from hullbot.backtest import build_targets, run
from hullbot.bot import Bot
from hullbot.broker import BybitBroker, Fill, NothingToSell, PaperBroker, Rejected, Uncertain
from hullbot.data import DAY, HOUR, history_1h, load_csv, to_daily
from hullbot.strategy import decide, plan

logging.disable(logging.CRITICAL)
BARS = [(i * HOUR, 100, 100, 100, 100, 1) for i in range(10)]


def at(**k):
    out = [0] * 10
    for i, v in k.items():
        out[int(i[1:])] = v
    return out


class Rules(unittest.TestCase):
    def test_decide(self):
        self.assertEqual(decide(0, 1, 1), 1)      # AL-BUY + 일봉 상승 -> 매수
        self.assertEqual(decide(0, 1, -1), 0)     # AL-BUY + 일봉 하락 -> 관망
        self.assertEqual(decide(1, -1, 1), 0)     # SAT-SELL -> 매도
        self.assertEqual(decide(1, 0, -1), 0)     # 일봉 하락 전환 -> 매도
        self.assertEqual(decide(1, 0, 1), 1)
        self.assertEqual(decide(0, 0, 1), 0)      # 표시 없이는 매수하지 않음
        self.assertEqual(decide(0, 1, -1, use_daily=False), 1)

    def test_plan(self):
        up = [1] * 10
        self.assertEqual(plan(BARS, at(i9=1), up, False, 8 * HOUR)[0], "buy")
        self.assertEqual(plan(BARS, at(i5=1), up, False, 4 * HOUR)[0], "stale")
        self.assertEqual(plan(BARS, at(i5=-1), up, True, 4 * HOUR)[0], "sell")
        self.assertEqual(plan(BARS, at(i5=1, i7=-1), up, False, 4 * HOUR)[0], None)
        self.assertEqual(plan(BARS, at(i5=1), up, False, 9 * HOUR)[0], None)

    def test_backtest_fills_next_open_and_costs(self):
        bars = [(0, 10, 10, 10, 10, 1), (HOUR, 20, 20, 20, 30, 1), (2 * HOUR, 40, 40, 40, 40, 1)]
        r = run(bars, [1, 0, 0], 0.01)  # 20에 사서 40에 판다
        self.assertAlmostEqual(r["return"], 2 * 0.99 ** 2 - 1)


class FakeBroker:
    def __init__(self):
        self.calls, self.fail, self.found = [], None, None

    def buy_budget(self, state):
        return 1e9

    def lookup(self, link_id):
        return self.found

    def market(self, side, amount, link_id):
        self.calls.append((side, amount, link_id))
        if self.fail:
            raise self.fail
        return Fill(amount / 100, 100.0, amount) if side == "Buy" else Fill(amount, 90.0, amount * 90)


class BotFlow(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.cfg = dict(config.DEFAULTS)
        self.base = int(time.time() * 1000) // HOUR * HOUR - 10 * HOUR
        self.sig, self.day = [0] * 10, [1] * 10
        import hullbot.bot as mod
        old = mod.evaluate
        self.addCleanup(setattr, mod, "evaluate", old)
        mod.evaluate = lambda *a: (self.sig, self.day)
        self.fake = FakeBroker()

    def bot(self):
        bars = [(self.base + b[0], *b[1:]) for b in BARS]
        return Bot(self.cfg, self.fake, self.dir.name, lambda s: (bars, []))

    def primed(self, **state):
        b = self.bot()
        b.state.update({"last_bar": self.base + 8 * HOUR, **state})
        b.save()
        return b

    def test_first_run_never_trades(self):
        self.sig = at(i9=1)
        b = self.bot()
        b.step()
        self.assertEqual(self.fake.calls, [])

    def test_buy_once_then_sell(self):
        self.sig = at(i9=1)
        b = self.primed()
        b.step(); b.step()
        self.assertEqual(len(self.fake.calls), 1)
        self.assertEqual(b.state["qty"], 1.0)
        b.state["last_bar"] -= HOUR
        self.sig = at(i9=-1)
        b.step()
        self.assertEqual(b.state["qty"], 0.0)
        self.assertAlmostEqual(b.state["realized_pnl"], -10)

    def test_uncertain_order_is_not_duplicated_after_restart(self):
        self.sig = at(i9=1)
        self.fake.fail = Uncertain("시간 초과")
        with self.assertRaises(Uncertain):
            self.primed().step()
        self.fake.fail, self.fake.found = None, Fill(1.0, 100.0, 100.0)
        b = self.bot()  # 재시작: 거래소에 이미 체결된 주문이 있음
        b.step()
        self.assertEqual(len(self.fake.calls), 1)
        self.assertEqual(b.state["qty"], 1.0)
        self.assertIsNone(b.state["pending"])

    def test_unplaced_order_retries_with_same_id(self):
        self.sig = at(i9=1)
        self.fake.fail = Uncertain("시간 초과")
        b = self.primed()
        with self.assertRaises(Uncertain):
            b.step()
        self.fake.fail = None
        b.step()
        self.assertEqual(self.fake.calls[0], self.fake.calls[1])

    def test_old_unplaced_buy_is_dropped(self):
        b = self.primed(pending={"side": "Buy", "amount": 100, "bar": self.base, "why": ""})
        b.step()
        self.assertEqual(self.fake.calls, [])
        self.assertIsNone(b.state["pending"])

    def test_rejected_sell_keeps_retrying(self):
        self.sig = at(i9=-1)
        self.fake.fail = Rejected("거절")
        b = self.primed(qty=1.0, cost_usdt=100.0)
        with self.assertRaises(Rejected):
            b.step()
        self.fake.fail = None
        b.step()
        self.assertEqual(b.state["qty"], 0.0)

    def test_coins_moved_by_user(self):
        self.sig = at(i9=-1)
        self.fake.fail = NothingToSell("없음")
        b = self.primed(qty=1.0, cost_usdt=100.0)
        b.step()
        self.assertEqual(b.state["qty"], 0.0)

    def test_loss_limit_blocks_buys_only(self):
        self.sig = at(i9=1)
        b = self.primed(realized_pnl=-30.0)
        b.step()
        self.assertEqual(self.fake.calls, [])
        b = self.primed(realized_pnl=-30.0, qty=1.0, cost_usdt=100.0)
        self.sig = at(i9=-1)
        b.step()
        self.assertEqual(self.fake.calls[0][0], "Sell")

    def test_paper_round_trip_costs(self):
        p = PaperBroker(self.cfg, price=lambda s, side: 50000.0)
        buy = p.market("Buy", 100, "x")
        sell = p.market("Sell", buy.qty, "y")
        self.assertAlmostEqual(100 - sell.usdt, 0.24, places=2)


class Replay(unittest.TestCase):
    def test_live_loop_matches_backtest(self):
        """실제 과거 시세를 봇에 한 시간씩 흘려 넣으면 백테스트와 같은 포지션이 나와야 한다."""
        bars = history_1h("bybit", folder=config.ROOT / "data")[-26000:]
        daily = to_daily(bars)
        cfg = {**config.DEFAULTS, "max_loss_usdt": 1e9, "paper_balance_usdt": 1e6}
        n, hours = len(bars), 1500
        for strategy in ("1h+1d", "1d"):
            cfg["strategy"] = strategy
            want = build_targets(bars, mode=strategy)
            now = [n - hours]

            def data(symbol):
                end = bars[now[0]][0] + HOUR
                closed = [d for d in daily if d[0] + DAY <= end]
                return bars[now[0] - 998:now[0] + 1], closed[-999:]

            with tempfile.TemporaryDirectory() as folder:
                bot = Bot(cfg, PaperBroker(cfg, price=lambda s, side: bars[now[0]][4]), folder, data)
                bot.step()
                synced = want[now[0]] == 0  # 첫 실행은 다음 표시부터 따르므로 처음 일치할 때부터 비교
                compared = trades = 0
                for now[0] in range(n - hours + 1, n):
                    before = bot.state["qty"]
                    bot.step()
                    trades += (bot.state["qty"] > 0) != (before > 0)
                    synced = synced or want[now[0]] == 0
                    if synced:
                        compared += 1
                        self.assertEqual(int(bot.state["qty"] > 0), want[now[0]], bars[now[0]][0])
                self.assertGreater(compared, 200)
                self.assertGreater(trades, 0)


class Cache(unittest.TestCase):
    def test_damaged_row_is_cut_off(self):
        with tempfile.TemporaryDirectory() as folder:
            p = Path(folder) / "x.csv"
            p.write_text("1,1,1,1,1,1\n2,1,1,1,1,1\n3\n4,1,1,1,1,1\n")
            self.assertEqual([b[0] for b in load_csv(p)], [1, 2])


class BybitOrders(unittest.TestCase):
    """서명 요청은 가짜 응답으로 대체한다. 실제 주문은 보내지 않는다."""
    def setUp(self):
        import hullbot.broker as mod
        for name, fake in (("last_price", lambda s: 50000.0),):
            old = getattr(mod, name)
            setattr(mod, name, fake)
            self.addCleanup(setattr, mod, name, old)
        old = mod.time.sleep
        mod.time.sleep = lambda s: None
        self.addCleanup(setattr, mod.time, "sleep", old)
        b = self.b = BybitBroker.__new__(BybitBroker)
        b.symbol, b.coin, b.lot = "BTCUSDT", "BTC", {"minOrderAmt": "5", "basePrecision": "0.000001"}
        self.sent, self.create, self.orders, self.wallet = [], {"retCode": 0, "retMsg": "OK"}, [], "1"
        b._call = self.call

    def call(self, method, path, params):
        if path.endswith("create"):
            self.sent.append(params)
            if isinstance(self.create, Exception):
                raise self.create
            return self.create
        if path.endswith("wallet-balance"):
            coin = {"coin": params["coin"], "walletBalance": self.wallet, "locked": "0", "spotBorrow": "0"}
            return {"retCode": 0, "result": {"list": [{"coin": [coin]}]}}
        return {"retCode": 0, "result": {"list": self.orders}}

    def order(self, side, status="Filled", qty="0.002", value="100", fee=None):
        return {"side": side, "orderStatus": status, "cumExecQty": qty, "cumExecValue": value, "cumFeeDetail": fee or {}}

    def test_buy_subtracts_coin_fee(self):
        self.orders = [self.order("Buy", fee={"BTC": "0.000002"})]
        f = self.b.market("Buy", 100.009, "id")
        self.assertEqual((self.sent[0]["qty"], self.sent[0]["marketUnit"]), ("100.00", "quoteCoin"))
        self.assertAlmostEqual(f.qty, 0.001998)
        self.assertAlmostEqual(f.price, 50000)

    def test_sell_rounds_down_and_caps_at_wallet(self):
        self.wallet = "0.0019989"
        self.orders = [self.order("Sell", fee='{"USDT": "0.1"}')]
        f = self.b.market("Sell", 0.002, "id")
        self.assertEqual((self.sent[0]["qty"], self.sent[0]["marketUnit"]), ("0.001998", "baseCoin"))
        self.assertAlmostEqual(f.usdt, 99.9)

    def test_nothing_to_sell(self):
        self.wallet = "0"
        with self.assertRaises(NothingToSell):
            self.b.market("Sell", 0.002, "id")
        self.assertEqual(self.sent, [])

    def test_error_kinds(self):
        self.create = {"retCode": 170131, "retMsg": "Insufficient balance"}
        with self.assertRaises(Rejected):
            self.b.market("Buy", 100, "id")
        self.create = {"retCode": 170141, "retMsg": "Duplicate"}
        with self.assertRaises(Uncertain):
            self.b.market("Buy", 100, "id")
        self.create = TimeoutError()
        with self.assertRaises(Uncertain):
            self.b.market("Buy", 100, "id")
        self.create = {"retCode": 0, "retMsg": "OK"}
        self.orders = [self.order("Buy", "New", "0", "0")]
        with self.assertRaises(Uncertain):
            self.b.market("Buy", 100, "id")
        self.orders = [self.order("Buy", "Cancelled", "0", "0")]
        with self.assertRaises(Rejected):
            self.b.market("Buy", 100, "id")


if __name__ == "__main__":
    unittest.main()
