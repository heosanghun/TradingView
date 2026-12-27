"""차트의 지표 보조선을 봉마다 값으로 바꾼다. 학습(learn.py)과 실시간 봇이 같은 함수를 쓴다.

모든 값은 그 봉이 마감된 시점에 알 수 있는 정보만 쓴다. 입력은 하이킨아시 봉이다.
"""
from math import nan, sqrt

from .indicators import hma


def sma(a, n):
    out, s = [nan] * len(a), 0.0
    for i, x in enumerate(a):
        s += x
        if i >= n:
            s -= a[i - n]
        if i >= n - 1:
            out[i] = s / n
    return out


def bollinger(c, n=200, mult=2.0):
    """(중심선, 상단, 하단)"""
    base = c[0]  # 큰 수의 제곱 누적 오차를 줄이려고 첫 값을 뺀다
    d = [x - base for x in c]
    m, q = sma(d, n), sma([x * x for x in d], n)
    sd = [sqrt(max(0.0, b - a * a)) for a, b in zip(m, q)]
    mid = [x + base for x in m]
    return mid, [a + mult * s for a, s in zip(mid, sd)], [a - mult * s for a, s in zip(mid, sd)]


def rsi(c, n):
    out, ag, al = [nan] * len(c), 0.0, 0.0
    for i in range(1, len(c)):
        d = c[i] - c[i - 1]
        g, l = max(d, 0.0), max(-d, 0.0)
        if i <= n:
            ag, al = ag + g / n, al + l / n
            if i < n:
                continue
        else:
            ag, al = (ag * (n - 1) + g) / n, (al * (n - 1) + l) / n
        out[i] = 100.0 if al == 0 else 100 - 100 / (1 + ag / al)
    return out


def stoch_rsi(c, k=3, d=3, n=14, stoch=14):
    r = rsi(c, n)
    first = n + stoch - 1
    raw = []
    for i in range(first, len(r)):
        w = r[i - stoch + 1:i + 1]
        lo, hi = min(w), max(w)
        raw.append(0.0 if hi == lo else (r[i] - lo) / (hi - lo) * 100)
    ks = sma(raw, k)
    ds = sma(ks[k - 1:], d)
    pad = [nan] * min(first, len(c))
    return (pad + ks)[:len(c)], (pad + [nan] * (k - 1) + ds)[:len(c)]


def ut_side(bars, key=3.0):
    """UT Bot 스탑 라인 위면 1(초록 봉), 아래면 -1(빨강 봉). ATR 기간 1."""
    out, stop = [0] * len(bars), 0.0
    for i in range(1, len(bars)):
        _, _, h, l, c, _ = bars[i]
        pc = bars[i - 1][4]
        loss, prev = key * max(h - l, abs(h - pc), abs(l - pc)), stop
        if c > prev and pc > prev:
            stop = max(prev, c - loss)
        elif c < prev and pc < prev:
            stop = min(prev, c + loss)
        else:
            stop = c - loss if c > prev else c + loss
        out[i] = 1 if c > stop else -1 if c < stop else out[i - 1]
    return out


def swings(bars, n=7, ob=70, os=30):
    """RSI Swing의 최근 저점이 직전 저점보다 높으면(HL) 1, 낮으면(LL) -1. 고점(HH/LH)도 같은 방식."""
    r = rsi([b[4] for b in bars], n)
    low = high = prev_low = prev_high = None
    state, lows, highs = 0, [0] * len(bars), [0] * len(bars)
    for i, b in enumerate(bars):
        if r[i] >= ob and state != 1:
            state, prev_high, high = 1, high, b[2]
        elif r[i] <= os and state != -1:
            state, prev_low, low = -1, low, b[3]
        if state == 1:
            high = max(high, b[2])
        elif state == -1:
            low = min(low, b[3])
        if prev_low is not None:
            lows[i] = 1 if low > prev_low else -1
        if prev_high is not None:
            highs[i] = 1 if high > prev_high else -1
    return lows, highs


def features(ha, real_close):
    """봉마다 보조선 상태를 담은 열(이름 -> 값 목록)."""
    c = [b[4] for b in ha]
    mid, up, lo = bollinger(c)
    k, d = stoch_rsi(c)
    h = hma(c, 55)
    lows, highs = swings(ha)
    vol, avg = [b[5] for b in ha], sma([b[5] for b in ha], 50)
    n = len(ha)
    back = lambda a, i, j: a[i - j] if i >= j else nan
    return {
        "bb_pos": [(c[i] - lo[i]) / (up[i] - lo[i]) if up[i] > lo[i] else nan for i in range(n)],
        "bb_width": [(up[i] - lo[i]) / mid[i] * 100 for i in range(n)],
        "mid_slope": [(mid[i] / back(mid, i, 24) - 1) * 100 for i in range(n)],
        "mid_gap": [(real_close[i] / mid[i] - 1) * 100 for i in range(n)],
        "hull_depth": [(c[i] / h[i] - 1) * 100 for i in range(n)],
        "ut": ut_side(ha),
        "swing_low": lows, "swing_high": highs,
        "stoch_k": k, "stoch_gap": [a - b for a, b in zip(k, d)],
        "volume": [vol[i] / avg[i] if avg[i] else nan for i in range(n)],
    }
