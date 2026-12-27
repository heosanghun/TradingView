import logging
import tempfile
import unittest

from hullbot import config, learn
from hullbot.bot import Bot, seconds_to_next_check
from hullbot.broker import PaperBroker
from hullbot.data import DAY, HOUR, MIN5, history_5m, resample
from hullbot.strategy import signals

logging.disable(logging.CRITICAL)


def close_times(bars, step):
    end = bars[-1][0] + MIN5
    return [b for b in resample(bars, step) if b[0] + step <= end]


class Learning(unittest.TestCase):
    def rows(self, effect):
        """bb_pos가 0.5보다 크면 effect만큼 더 버는 가상의 매매 기록(2022~2026)"""
        start, out = 1_640_995_200_000, []
        for i in range(5000):
            x = {k: (i * p % 101) / 100 for p, k in enumerate(learn.NAMES, 3)}
            noise = ((i * 7919) % 1000 / 1000 - 0.5) * 0.004
            out.append((start + i * 365 * DAY * 5 // 5000, noise + (effect if x["bb_pos"] > 0.5 else 0), x))
        return out

    def test_finds_a_real_effect(self):
        m, _ = learn.train(self.rows(0.01), 0.0012)
        r = m["results"]["test"]
        self.assertGreater(r["correlation"], 0.9)
        self.assertGreater(r["learned"]["avg_net"], r["all"]["avg_net"] + 0.004)

    def test_finds_nothing_in_noise(self):
        m, _ = learn.train(self.rows(0.0), 0.0012)
        self.assertLess(abs(m["results"]["test"]["correlation"]), 0.1)

    def test_costs(self):
        r = learn.summary([0.01, -0.01], 0.0)
        self.assertAlmostEqual(r["return"], 1.01 * 0.99 - 1)
        self.assertAlmostEqual(learn.summary([0.0], 0.0012)["avg_net"], -0.0024, places=5)

    def test_saved_model_kept_periods_apart(self):
        m = learn.load()
        n = sum(m["results"][k]["all"]["trades"] for k in ("train", "valid", "test"))
        self.assertGreater(n, 12000)
        self.assertEqual(set(m["points"]), set(learn.NAMES))


class Replay5m(unittest.TestCase):
    """실제 과거 5분봉을 하나씩 흘려 넣어, 학습에 쓴 계산과 봇의 매매가 같은지 본다."""
    @classmethod
    def setUpClass(cls):
        cls.bars = history_5m(folder=config.ROOT / "data")[-330_000:]
        cls.big = {s: close_times(cls.bars, s) for s in (HOUR, DAY)}
        cls.sig, _, cls.cols = learn.table(cls.bars, *[(b, signals(b)[0]) for b in cls.big.values()])
        cls.model = learn.load()

    def replay(self, strategy, steps):
        bars, n = self.bars, len(self.bars)
        now = [n - steps]

        def data(symbol):
            end = bars[now[0]][0] + MIN5
            big = [[b for b in self.big[s][-1200:] if b[0] + s <= end][-999:] for s in (HOUR, DAY)]
            return [bars[now[0] - 998:now[0] + 1], *big]

        cfg = {**config.DEFAULTS, "strategy": strategy, "max_loss_usdt": 1e9, "paper_balance_usdt": 1e6}
        with tempfile.TemporaryDirectory() as folder:
            bot = Bot(cfg, PaperBroker(cfg, price=lambda s, side: bars[now[0]][4]), folder, data_5m=data)
            bot.step()
            want, trades = 0, 0
            for now[0] in range(n - steps + 1, n):
                i = now[0]
                x = {k: v[i] for k, v in self.cols.items()}
                s = learn.score(self.model, x)
                if self.sig[i] == 1 and (strategy == "5m" or s >= self.model["cut"]):
                    want, trades = 1, trades + (not want)
                elif self.sig[i] == -1:
                    want = 0
                bot.step()
                self.assertEqual(int(bot.state["qty"] > 0), want, (strategy, bars[i][0]))
                self.assertAlmostEqual(bot.view["lines"]["score"], s, places=5)
            return trades

    def test_every_marker(self):
        self.assertGreater(self.replay("5m", 900), 5)

    def test_learned_lines(self):
        self.assertGreater(self.replay("5m+lines", 900), 2)


class Switching(unittest.TestCase):
    def test_change_of_frame_waits_for_next_marker(self):
        bars = history_5m(folder=config.ROOT / "data")[-120_000:]
        hourly, daily = close_times(bars, HOUR), close_times(bars, DAY)
        cfg = dict(config.DEFAULTS)
        with tempfile.TemporaryDirectory() as folder:
            bot = Bot(cfg, PaperBroker(cfg, price=lambda s, side: 50000.0), folder,
                      lambda s: (hourly[-999:], daily[-999:]), lambda s: (bars[-999:], hourly[-999:], daily[-999:]))
            bot.step()
            bot.state.update(qty=0.002, cost_usdt=100.0)
            cfg["strategy"] = "5m"
            bot.step()
            self.assertEqual((bot.state["qty"], bot.state["last_bar"]), (0.002, bars[-1][0]))
            cfg["strategy"] = "1h+1d"
            bot.step()
            self.assertEqual((bot.state["qty"], bot.state["last_bar"]), (0.002, hourly[-1][0]))

    def test_check_times(self):
        self.assertLessEqual(seconds_to_next_check(MIN5), 305)
        self.assertGreater(seconds_to_next_check(MIN5), 5)


if __name__ == "__main__":
    unittest.main()
