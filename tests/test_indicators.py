"""캡처 이미지의 표시 시각과 계산한 신호가 일치하는지, 미래 참조가 없는지 검사한다."""
import unittest
from datetime import datetime, timedelta, timezone
from math import isnan
from random import Random

from hullbot.config import ROOT
from hullbot.data import DAY, HOUR, history_1h, to_daily
from hullbot.indicators import flips, heikin_ashi, hull_trend, ut_bot, wma
from hullbot.strategy import evaluate, signals

KST = timezone(timedelta(hours=9))


def marks(bars, sig, start, end, tz, fmt):
    a, b = start.timestamp() * 1000, end.timestamp() * 1000
    return [("+" if s > 0 else "-") + datetime.fromtimestamp(x[0] / 1000, tz).strftime(fmt)
            for x, s in zip(bars, sig) if s and a <= x[0] <= b]


class Screenshots(unittest.TestCase):
    """기대값은 캡처 이미지에서 표시의 가로 위치를 읽어 확인한 것이다.

    캡처는 CRYPTO 지수, 여기는 Bybit 시세라 12-24 SAT-SELL만 1시간 빠르다(캡처 02시, Bybit 01시).
    """
    @classmethod
    def setUpClass(cls):
        cls.h = history_1h("bybit", folder=ROOT / "data")
        cls.d = to_daily(cls.h)

    def test_hourly(self):
        got = marks(self.h, signals(self.h)[1], datetime(2026, 12, 20, tzinfo=KST),
                    datetime(2026, 12, 27, 18, tzinfo=KST), KST, "%d %H")
        self.assertEqual(got, ["-20 10", "+22 13", "-24 01", "+24 16", "-26 02", "+27 05", "-27 07", "+27 16"])

    def test_daily(self):
        got = marks(self.d, signals(self.d)[1], datetime(2026, 8, 5, tzinfo=timezone.utc),
                    datetime(2026, 12, 26, tzinfo=timezone.utc), timezone.utc, "%m-%d")
        self.assertEqual(got, ["+08-09", "-08-11", "+08-20", "-09-14", "+09-22", "-10-11", "+12-25"])

    def test_daily_ut_bot(self):
        got = marks(self.d, ut_bot(heikin_ashi(self.d)), datetime(2026, 9, 1, tzinfo=timezone.utc),
                    datetime(2026, 12, 26, tzinfo=timezone.utc), timezone.utc, "%m-%d")
        self.assertEqual(got, ["-09-13", "+09-19", "-10-08"])

    def test_no_lookahead(self):
        """과거 시점까지만 잘라 계산해도 그때의 신호가 같아야 한다."""
        bars = self.h[-4000:]
        sig, day = evaluate(bars, to_daily(bars))
        for cut in range(3000, 4000, 37):
            part = bars[:cut + 1]
            whole_days = [d for d in to_daily(part) if d[0] + DAY <= part[-1][0] + HOUR]
            s, d = evaluate(part, whole_days)
            self.assertEqual((s[-1], d[-1]), (sig[cut], day[cut]))


class Math(unittest.TestCase):
    def test_wma_matches_definition(self):
        r = Random(1)
        a = [r.uniform(1e4, 1e5) for _ in range(5000)]
        out = wma(a, 55)
        for i in (54, 55, 777, 4999):
            self.assertAlmostEqual(out[i], sum(a[i - k] * (55 - k) for k in range(55)) / 1540, places=5)
        self.assertTrue(isnan(out[53]))

    def test_flips(self):
        self.assertEqual(flips([0, 1, 1, -1, 1]), [0, 0, 0, -1, 1])


if __name__ == "__main__":
    unittest.main()
