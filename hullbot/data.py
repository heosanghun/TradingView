"""공개 시세(API 키 불필요) 수집과 CSV 캐시."""
import csv
import json
import os
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

MIN5 = 300_000
HOUR = 3_600_000
DAY = 86_400_000


def http_json(url, params=None, retries=4, timeout=15):
    if params:
        url += "?" + urllib.parse.urlencode(params)
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "hullbot/1.0"})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.load(r)
        except Exception:
            if attempt == retries - 1:
                raise
            time.sleep(2 ** attempt)


def bybit_klines(symbol, category, interval, start=None, limit=1000):
    """interval: '5', '60' 또는 'D'. 시간 오름차순으로 돌려준다(마지막 봉은 미마감일 수 있음)."""
    p = {"category": category, "symbol": symbol, "interval": interval, "limit": limit}
    if start is not None:
        p["start"] = start
        p["end"] = start + limit * {"5": MIN5, "60": HOUR, "D": DAY}[interval] - 1
    r = http_json("https://api.bybit.com/v5/market/kline", p)
    if r["retCode"] != 0:
        raise RuntimeError(f"Bybit 시세 오류: {r['retMsg']}")
    return [(int(k[0]), *map(float, k[1:6])) for k in reversed(r["result"]["list"])]


def binance_klines(symbol, interval, start, limit=1000):
    r = http_json("https://api.binance.com/api/v3/klines",
                  {"symbol": symbol, "interval": interval, "startTime": start, "limit": limit})
    return [(int(k[0]), *map(float, k[1:6])) for k in r]


def closed_only(bars, step, now_ms):
    """아직 마감되지 않은 봉을 제거한다(신호 번복 방지)."""
    return [b for b in bars if b[0] + step <= now_ms]


def load_csv(path):
    """캐시를 읽는다. 손상된 행이 있으면 그 앞까지만 쓰고 나머지는 다시 받게 한다."""
    bars = []
    with open(path, newline="") as f:
        for r in csv.reader(f):
            if len(r) != 6 or (bars and int(r[0]) <= bars[-1][0]):
                break
            bars.append((int(r[0]), *map(float, r[1:])))
    return bars


def history_1h(source="binance", symbol="BTCUSDT", folder="data"):
    """1시간봉 전체 이력. CSV에 저장하고 다음 실행 때는 새 봉만 받는다."""
    path = Path(folder) / f"{source}_{symbol}_1h.csv"
    path.parent.mkdir(parents=True, exist_ok=True)
    bars = load_csv(path) if path.exists() else []
    first = 1_502_928_000_000 if source == "binance" else 1_585_094_400_000
    cur = bars[-1][0] + HOUR if bars else first
    saved_until = cur
    now = int(time.time() * 1000)
    while cur + HOUR <= now:
        if source == "binance":
            got = binance_klines(symbol, "1h", cur)
        else:
            got = bybit_klines(symbol, "linear", "60", cur)
        got = [b for b in closed_only(got, HOUR, now) if b[0] >= cur]
        if not got:
            break
        bars += got
        cur = got[-1][0] + HOUR
        time.sleep(0.05)
    if cur > saved_until:  # 다른 명령이 동시에 읽어도 반쯤 쓰인 파일을 보지 않게 통째로 교체한다
        tmp = path.with_suffix(f".{os.getpid()}.tmp")
        with open(tmp, "w", newline="") as f:
            csv.writer(f).writerows(bars)
        try:
            os.replace(tmp, path)
        except PermissionError:  # 다른 명령이 파일을 여는 중이면 이번 저장은 건너뛴다
            tmp.unlink()
    return bars


def to_daily(bars_1h):
    """1시간봉 -> UTC 일봉(한국시간 09시 시작, 트레이딩뷰 일봉과 같은 기준)."""
    out = []
    for t, o, h, l, c, v in bars_1h:
        d = t // DAY * DAY
        if out and out[-1][0] == d:
            p = out[-1]
            out[-1] = (d, p[1], max(p[2], h), min(p[3], l), c, p[5] + v)
        else:
            out.append((d, o, h, l, c, v))
    return out


def resample(bars, step):
    """작은 봉을 step(밀리초) 봉으로 합친다. 일부만 있는 마지막 봉도 나오므로 마감 여부는 쓰는 쪽에서 가린다."""
    out = []
    for t, o, h, l, c, v in bars:
        d = t // step * step
        if out and out[-1][0] == d:
            p = out[-1]
            out[-1] = (d, p[1], max(p[2], h), min(p[3], l), c, p[5] + v)
        else:
            out.append((d, o, h, l, c, v))
    return out


def history_5m(symbol="BTCUSDT", folder="data", start=1_640_995_200_000):
    """5분봉 이력(Binance, 2022년부터). 구간을 나눠 동시에 받고 CSV에 저장한다."""
    path = Path(folder) / f"binance_{symbol}_5m.csv"
    path.parent.mkdir(parents=True, exist_ok=True)
    bars = load_csv(path) if path.exists() else []
    now, cur = int(time.time() * 1000), bars[-1][0] + MIN5 if bars else start
    slots = range(cur, now - MIN5 + 1, 1000 * MIN5)
    if not slots:
        return bars
    with ThreadPoolExecutor(8) as pool:
        for lo, got in zip(slots, pool.map(lambda t: binance_klines(symbol, "5m", t), slots)):
            bars += [b for b in closed_only(got, MIN5, now) if lo <= b[0] < lo + 1000 * MIN5]
    tmp = path.with_suffix(f".{os.getpid()}.tmp")
    with open(tmp, "w", newline="") as f:
        csv.writer(f).writerows(bars)
    try:
        os.replace(tmp, path)
    except PermissionError:
        tmp.unlink()
    return bars
