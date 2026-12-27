"""달러 비트코인 시세(BTCUSD). Coinbase, Bitstamp, Kraken의 평균이다.

트레이딩뷰의 CRYPTO:BTCUSD는 여러 거래소를 합친 지수라 공개 API가 없다. 세 거래소의 평균이 그 값과 몇 달러 안에서 맞는다.
테더 시세(BTCUSDT)는 수십 달러 어긋나 표시가 다르게 뜰 수 있다.
"""
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

from .data import DAY, HOUR, MIN5, http_json

MIN = 60_000
STEPS = {"1m": MIN, "3m": 3 * MIN, "5m": MIN5, "15m": 15 * MIN, "30m": 30 * MIN, "1h": HOUR, "2h": 2 * HOUR,
         "4h": 4 * HOUR, "6h": 6 * HOUR, "12h": 12 * HOUR, "1d": DAY, "3d": 3 * DAY, "1w": 7 * DAY, "1M": None}
NATIVE = (DAY, HOUR, 15 * MIN, MIN5, MIN)  # 세 거래소가 모두 주는 봉
LIVE, TAIL = 2, 20  # 1분봉과 나머지 봉을 다시 받는 간격(초)
MAX_BARS = 8_000


def iso(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def get(url, params):
    return http_json(url, params, retries=2, timeout=8)


def coinbase(step, start, end):
    pages = [(t, min(t + 299 * step, end)) for t in range(start, end + 1, 300 * step)]
    with ThreadPoolExecutor(4) as pool:
        got = pool.map(lambda p: get("https://api.exchange.coinbase.com/products/BTC-USD/candles",
                                     {"granularity": step // 1000, "start": iso(p[0]), "end": iso(p[1])}), pages)
        return [(int(t) * 1000, float(o), float(h), float(l), float(c), float(v)) for r in got for t, l, h, o, c, v in r]


def bitstamp(step, start, end):
    out = []
    for t in range(start, end + 1, 1000 * step):
        n = min(1000, (end - t) // step + 1)
        r = get("https://www.bitstamp.net/api/v2/ohlc/btcusd/", {"step": step // 1000, "limit": n, "start": t // 1000})
        out += [(int(x["timestamp"]) * 1000, *(float(x[k]) for k in ("open", "high", "low", "close", "volume")))
                for x in r["data"]["ohlc"]]
    return out


def kraken(step, start, end):
    """최근 720개만 준다."""
    r = get("https://api.kraken.com/0/public/OHLC", {"pair": "XBTUSD", "interval": step // MIN, "since": start // 1000 - 1})
    if r["error"]:
        raise RuntimeError(f"Kraken: {r['error']}")
    rows = next(v for k, v in r["result"].items() if k != "last")
    return [(int(x[0]) * 1000, float(x[1]), float(x[2]), float(x[3]), float(x[4]), float(x[6])) for x in rows]


def bucket(t, interval):
    if interval == "1M":
        d = datetime.fromtimestamp(t / 1000, timezone.utc)
        return int(datetime(d.year, d.month, 1, tzinfo=timezone.utc).timestamp() * 1000)
    shift = 4 * DAY if interval == "1w" else 0  # 1970-01-01은 목요일, 주봉은 월요일 시작
    return (t - shift) // STEPS[interval] * STEPS[interval] + shift


def merge(bars, interval):
    out = []
    for t, o, h, l, c, v in bars:
        b = bucket(t, interval)
        if out and out[-1][0] == b:
            p = out[-1]
            out[-1] = (b, p[1], max(p[2], h), min(p[3], l), c, p[5] + v)
        else:
            out.append((b, o, h, l, c, v))
    return out


def average(raw):
    """거래소별 {시각: 봉} -> 평균 봉. 어떤 거래소가 빠진 봉은 평소 가격 차이만큼 보정해 높이가 튀지 않게 한다."""
    names, offsets = [n for n in raw if raw[n]], {}
    times = sorted(set().union(*(raw[n] for n in names)))
    full = [t for t in times if all(t in raw[n] for n in names)][-200:]

    def offset(have):
        if have not in offsets:
            gaps = [sum(raw[n][t][4] for n in names) / len(names) - sum(raw[n][t][4] for n in have) / len(have) for t in full]
            offsets[have] = sum(gaps) / len(gaps) if gaps else 0.0
        return offsets[have]

    out = []
    for t in times:
        have = tuple(n for n in names if t in raw[n])
        add = 0.0 if len(have) == len(names) else offset(have)
        rows = [raw[n][t] for n in have]
        out.append((t, *(sum(r[i] for r in rows) / len(rows) + add for i in range(1, 5)), sum(r[5] for r in rows)))
    return out


class UsdIndex:
    def __init__(self, sources=None, clock=time.time):
        self.sources, self.clock = sources or {"coinbase": coinbase, "bitstamp": bitstamp, "kraken": kraken}, clock
        self.raw = {s: {n: {} for n in self.sources} for s in NATIVE}
        self.fetched, self.oldest, self.cache = {}, {}, {}
        self.locks = {s: threading.Lock() for s in NATIVE}

    def _fetch(self, step, start, end, names=None):
        """여러 거래소에서 동시에 받는다. 일부가 실패하면 나머지로 이어 간다."""
        names, errors = names or list(self.sources), []
        with ThreadPoolExecutor(len(names)) as pool:
            jobs = {n: pool.submit(self.sources[n], step, start, end) for n in names}
        for n, job in jobs.items():
            try:
                self.raw[step][n].update({b[0]: b for b in job.result() if start <= b[0] <= end})
            except Exception as e:
                errors.append(f"{n}: {type(e).__name__}")
        if len(errors) == len(names):
            raise RuntimeError(f"달러 시세를 받지 못함 ({', '.join(errors)})")
        self.cache.pop(step, None)

    def _refresh(self, step, max_age):
        now = self.clock()
        last = self.fetched.get(step)
        if last and now - last < max_age and int(now * 1000) // step == int(last * 1000) // step:
            return
        end = int(now * 1000) // step * step
        if last is None:
            start = end - 1199 * step
            self.oldest[step] = start
        else:
            start = int(last * 1000) // step * step - 2 * step  # 이미 받은 봉도 최종값으로 고쳐 받는다
        self._fetch(step, start, end)
        self.fetched[step] = now
        if len(self._bars(step)) > MAX_BARS:
            cut = self._bars(step)[-MAX_BARS // 2][0]
            for n in self.raw[step]:
                self.raw[step][n] = {t: b for t, b in self.raw[step][n].items() if t >= cut}
            self.oldest[step] = cut
            self.cache.pop(step, None)

    def _bars(self, step):
        if step not in self.cache:
            self.cache[step] = average(self.raw[step])
        return self.cache[step]

    def _with_live(self, step):
        """봉 자료에 방금까지의 1분봉을 얹어 진행 중인 봉을 최신으로 만든다."""
        bars, seen = list(self._bars(step)), int(self.fetched[step] * 1000) // MIN * MIN
        if step == MIN:
            return bars
        with self.locks[MIN]:
            self._refresh(MIN, LIVE)
            minutes = [m for m in self._bars(MIN)[-60:] if m[0] >= seen]
        for t, o, h, l, c, v in minutes:
            b, p = t // step * step, bars[-1]
            if b == p[0]:
                bars[-1] = (b, p[1], max(p[2], h), min(p[3], l), c, p[5])
            elif b > p[0]:
                bars.append((b, o, h, l, c, v))
        return bars

    def klines(self, interval, limit=1000, end=None):
        """차트용. 마지막 봉은 진행 중이다. end(ms) 이전 봉이 필요하면 과거를 더 받는다."""
        if interval not in STEPS:
            raise ValueError("없는 주기입니다")
        limit, size = max(1, min(int(limit), 1000)), STEPS[interval] or 31 * DAY
        step = next(s for s in NATIVE if size % s == 0)
        with self.locks[step]:
            self._refresh(step, LIVE if step == MIN else TAIL)
            now = int(self.clock() * 1000)
            stop = now if end is None else min(int(end), now)
            want = min(limit * (size // step), 1800)
            start = bucket(stop - (want - 1) * step, interval)
            if start < self.oldest[step] and len(self._bars(step)) < MAX_BARS - 2000:
                self._fetch(step, start, self.oldest[step] - step, [n for n in self.sources if n != "kraken"])
                self.oldest[step] = start
            first = self.oldest[step]
            bars = [b for b in self._with_live(step) if start <= b[0] <= stop]
        out = merge(bars, interval)
        if out and out[0][0] < first:  # 앞부분이 잘린 봉은 내보내지 않는다
            out = out[1:]
        return out[-limit:]

    def closed(self, step, n=1000):
        """봇용. 마감된 봉만 준다. 방금 마감된 봉을 세 거래소가 다 줄 때까지 기다리고, 45초가 지나면 두 곳으로 판단한다."""
        now = self.clock() * 1000
        newest = int(now) // step * step - step
        with self.locks[step]:
            have = lambda: sum(newest in r for r in self.raw[step].values())
            self._refresh(step, 0)
            need = min(len(self.sources), 3 if now - newest - step < 45_000 else 2)
            if have() < need:
                raise RuntimeError("최신 마감 봉이 아직 도착하지 않음")
            bars = [b for b in self._bars(step) if b[0] <= newest][-n:]
        if any(b[0] - a[0] != step for a, b in zip(bars, bars[1:])):
            raise RuntimeError("시세에 빠진 봉이 있음")
        return bars

    def last(self):
        with self.locks[MIN]:
            self._refresh(MIN, LIVE)
            return self._bars(MIN)[-1][4]

    def day(self):
        """24시간 등락(차트 머리글과 관심 종목용)"""
        b = self.klines("5m", 288)
        last, first = b[-1][4], b[0][1]
        return {"last": last, "open": first, "change": last - first, "changePct": (last / first - 1) * 100,
                "high": max(x[2] for x in b), "low": min(x[3] for x in b), "volume": sum(x[5] for x in b),
                "quoteVolume": sum(x[5] * x[4] for x in b)}


INDEX = UsdIndex()
