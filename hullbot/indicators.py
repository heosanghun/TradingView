"""지표 계산. 트레이딩뷰 차트의 Pine 지표와 같은 값을 내도록 이식했다.

봉(bar)은 (time_ms, open, high, low, close, volume) 튜플이고 시간 오름차순이다.
"""
from math import floor, isnan, nan, sqrt


def heikin_ashi(bars):
    """실제 봉 -> 하이킨아시 봉. 사용자의 차트가 하이킨아시라 지표 입력도 이 값이다."""
    out = []
    po = pc = None
    for t, o, h, l, c, v in bars:
        hc = (o + h + l + c) / 4
        ho = (o + c) / 2 if po is None else (po + pc) / 2
        out.append((t, ho, max(h, ho, hc), min(l, ho, hc), hc, v))
        po, pc = ho, hc
    return out


def wma(a, n):
    """가중이동평균(최근 값 가중치 n). 앞부분의 nan은 건너뛴다. O(len(a))."""
    out = [nan] * len(a)
    norm = n * (n + 1) / 2
    start = next((i for i, x in enumerate(a) if not isnan(x)), len(a))
    if start + n > len(a):
        return out
    total = sum(a[start:start + n])
    weighted = sum(a[start + k] * (k + 1) for k in range(n))
    out[start + n - 1] = weighted / norm
    for i in range(start + n, len(a)):
        weighted += n * a[i] - total
        total += a[i] - a[i - n]
        out[i] = weighted / norm
    return out


def hma(a, n):
    half, full = wma(a, n // 2), wma(a, n)
    return wma([2 * x - y for x, y in zip(half, full)], floor(sqrt(n) + 0.5))


def hull_trend(closes, length=55):
    """Hull Suite 추세: HULL > HULL[2] 이면 1(초록), 아니면 -1(빨강), 계산 불가면 0."""
    h = hma(closes, length)
    return [
        0 if i < 2 or isnan(h[i - 2]) else (1 if h[i] > h[i - 2] else -1)
        for i in range(len(h))
    ]


def flips(trend):
    """추세 배열 -> 신호 배열. 1=AL-BUY(상승 전환), -1=SAT-SELL(하락 전환), 0=없음."""
    return [
        trend[i] if i and trend[i - 1] and trend[i] != trend[i - 1] else 0
        for i in range(len(trend))
    ]


def ut_bot(bars, key=3.0, atr_period=1):
    """UT Bot Alerts의 Buy(1)/Sell(-1) 신호. 비교와 참고용이다."""
    n = len(bars)
    sig = [0] * n
    stop = 0.0
    atr = None
    for i in range(1, n):
        _, _, h, l, c, _ = bars[i]
        pc = bars[i - 1][4]
        tr = max(h - l, abs(h - pc), abs(l - pc))
        atr = tr if atr is None else (atr * (atr_period - 1) + tr) / atr_period
        if i < atr_period:
            continue
        loss, prev = key * atr, stop
        if c > prev and pc > prev:
            stop = max(prev, c - loss)
        elif c < prev and pc < prev:
            stop = min(prev, c + loss)
        else:
            stop = c - loss if c > prev else c + loss
        if prev:
            if pc <= prev and c > stop:
                sig[i] = 1
            elif pc >= prev and c < stop:
                sig[i] = -1
    return sig
