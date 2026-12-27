import unittest

from hullbot.data import DAY, HOUR, MIN5
from hullbot.usd import MIN, UsdIndex, average, bucket, merge

NOW = 1_798_372_800_000  # 5분, 1시간 경계


def feed(gap, broken=False, missing=()):
    """가격이 시각에 따라 정해지는 가짜 거래소. gap만큼 비싸다."""
    def get(step, start, end):
        if broken:
            raise OSError("끊김")
        out = []
        for t in range(start // step * step, end + 1, step):
            if t >= start and t not in missing:
                p = 50_000 + (t // MIN) % 97 + gap
                out.append((t, p, p + 5, p - 5, p + 1, 1.0))
        return out
    return get


class Average(unittest.TestCase):
    def test_missing_exchange_does_not_shift_the_price(self):
        raw = {n: {b[0]: b for b in feed(g)(MIN5, NOW - 100 * MIN5, NOW)} for n, g in (("a", 0), ("b", 30), ("c", -60))}
        want = average(raw)
        for t in (NOW, NOW - 90 * MIN5):
            del raw["c"][t]
        for x, y in zip(average(raw), want):
            self.assertAlmostEqual(x[4], y[4], places=6)

    def test_buckets(self):
        self.assertEqual(bucket(NOW + MIN, "5m"), NOW)
        monday = 1_798_416_000_000 // DAY * DAY  # 2026-12-28 월요일
        self.assertEqual(bucket(monday + 3 * DAY, "1w"), monday)
        self.assertEqual(bucket(monday - MIN, "1w"), monday - 7 * DAY)
        self.assertEqual(merge([(0, 1, 3, 1, 2, 1), (MIN, 2, 5, 0, 4, 1)], "5m"), [(0, 1, 5, 0, 4, 2)])


class Index(unittest.TestCase):
    def make(self, now, **k):
        self.now = now
        return UsdIndex({"a": feed(0), "b": feed(30), "c": feed(-30, **k)}, clock=lambda: self.now / 1000)

    def test_closed_excludes_the_open_bar(self):
        ix = self.make(NOW + 5000)
        for step in (MIN5, HOUR, DAY):
            bars = ix.closed(step)
            self.assertEqual((bars[-1][0], len(bars)), (NOW // step * step - step, 1000))

    def test_waits_for_all_exchanges_then_accepts_two(self):
        late = {NOW - MIN5}
        ix = self.make(NOW + 5000, missing=late)
        with self.assertRaises(RuntimeError):
            ix.closed(MIN5)
        self.now += 50_000
        self.assertEqual(ix.closed(MIN5)[-1][0], NOW - MIN5)

    def test_one_broken_exchange_is_survived(self):
        ix = self.make(NOW + 60_000, broken=True)
        self.assertEqual(ix.closed(MIN5)[-1][0], NOW - MIN5)

    def test_all_broken(self):
        ix = UsdIndex({"a": feed(0, broken=True)}, clock=lambda: NOW / 1000)
        with self.assertRaises(RuntimeError):
            ix.klines("5m", 10)

    def test_live_bar_follows_the_minutes(self):
        ix = self.make(NOW + 5000)
        first = ix.klines("5m", 3)[-1]
        self.now += 3 * MIN  # 5분봉 자료는 새로 받을 때가 아니어도 1분봉으로 갱신된다
        ix.fetched[MIN5] = (self.now - 1000) / 1000
        ix.raw[MIN5]["a"][NOW] = (NOW, 1, 1, 1, 1, 1)
        live = ix.klines("5m", 3)[-1]
        self.assertEqual((first[0], live[0]), (NOW, NOW))
        self.assertAlmostEqual(live[4], ix.klines("1m", 1)[-1][4])

    def test_older_pages_join(self):
        ix = self.make(NOW + 5000)
        for iv, step in (("5m", MIN5), ("30m", 6 * MIN5), ("1h", HOUR), ("4h", 4 * HOUR)):
            new = ix.klines(iv, 1000)
            old = ix.klines(iv, 500, new[0][0] - 1)
            joined = old + new
            self.assertTrue(all(b[0] - a[0] == step for a, b in zip(joined, joined[1:])), iv)

    def test_bad_interval(self):
        with self.assertRaises(ValueError):
            self.make(NOW).klines("7m")


if __name__ == "__main__":
    unittest.main()
