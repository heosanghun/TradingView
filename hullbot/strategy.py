"""매매 규칙. 백테스트와 실시간 봇이 이 파일의 같은 함수를 쓴다.

매수: 1시간봉 AL-BUY 표시 + 일봉 추세가 상승(초록)
매도: 1시간봉 SAT-SELL 표시, 또는 일봉이 하락(빨강)으로 전환
모든 판단은 마감된 봉으로만 한다. 미마감 봉의 표시는 사라질 수 있기 때문이다.
"""
from .data import DAY, HOUR
from .indicators import flips, heikin_ashi, hull_trend


def signals(bars, length=55, heikin=True):
    """(추세 배열, AL-BUY/SAT-SELL 신호 배열)"""
    src = heikin_ashi(bars) if heikin else bars
    trend = hull_trend([b[4] for b in src], length)
    return trend, flips(trend)


def trend_at(bars, step, big, big_step, big_trend):
    """각 봉 '마감 시점'에 이미 마감돼 있던 마지막 큰 봉의 추세(미래 참조 없음)."""
    out, j = [], -1
    for b in bars:
        close_time = b[0] + step
        while j + 1 < len(big) and big[j + 1][0] + big_step <= close_time:
            j += 1
        out.append(big_trend[j] if j >= 0 else 0)
    return out


def daily_trend_at(bars_1h, bars_1d, trend_1d):
    return trend_at(bars_1h, HOUR, bars_1d, DAY, trend_1d)


def decide(position, signal_1h, trend_1d, use_daily=True, allow_short=False):
    """현재 포지션(1 롱, 0 없음, -1 숏)과 신호로 목표 포지션을 정한다."""
    if use_daily:
        if position == 1 and trend_1d == -1:
            position = 0
        if position == -1 and trend_1d == 1:
            position = 0
    if signal_1h == 1:
        return 1 if (not use_daily or trend_1d == 1) else 0
    if signal_1h == -1:
        return -1 if allow_short and (not use_daily or trend_1d == -1) else 0
    return position


def evaluate(bars_1h, bars_1d, strategy="1h+1d", length=55, heikin=True):
    """각 1시간봉의 (신호, 일봉 추세). strategy='1d'면 일봉의 표시를 신호로 쓴다."""
    trend_1d, _ = signals(bars_1d, length, heikin)
    day = daily_trend_at(bars_1h, bars_1d, trend_1d)
    sig = flips(day) if strategy == "1d" else signals(bars_1h, length, heikin)[1]
    return sig, day


def plan(bars_1h, sig, day, holding, last_bar, use_daily=True, max_age=2):
    """last_bar 이후 새로 마감된 봉들을 처리해 ('buy'|'sell'|'stale'|None, 이유)를 돌려준다.

    봇이 꺼져 있던 동안의 매도 신호는 늦게라도 실행하고, 오래된 매수 신호는 건너뛴다.
    """
    pos, bought_at, reason = int(holding), None, ""
    for i, bar in enumerate(bars_1h):
        if bar[0] <= last_bar:
            continue
        new = decide(pos, sig[i], day[i], use_daily)
        if new and not pos:
            bought_at, reason = i, "AL-BUY"
        elif pos and not new:
            reason = "SAT-SELL" if sig[i] == -1 else "일봉 하락 전환"
        elif sig[i] == 1 and not new:
            reason = "AL-BUY 표시가 떴지만 일봉이 하락이라 매수하지 않음"
        pos = new
    if holding and not pos:
        return "sell", reason
    if pos and not holding:
        age = len(bars_1h) - 1 - bought_at
        return ("buy", reason) if age <= max_age else ("stale", f"{age}봉 지난 매수 신호라 건너뜀")
    return None, reason
