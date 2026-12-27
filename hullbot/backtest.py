"""백테스트. 신호는 하이킨아시로 계산하되 체결은 '다음 봉 실제 시가'로 한다."""
from datetime import datetime, timezone

from .data import to_daily
from .strategy import decide, evaluate

YEAR_MS = 365.25 * 86_400_000


def run(bars, targets, cost, start=0, end=None):
    """targets[i]: i번째 봉 마감 때 정한 목표 포지션. i+1번째 봉 시가에 체결한다.

    cost: 편도 비용(수수료+슬리피지) 비율. 자산 전액, 1배 기준.
    """
    end = len(bars) if end is None else end
    eq, pos, entry_eq, trades = 1.0, 0, None, []
    peak, mdd, held = 1.0, 0.0, 0
    ref = bars[start][1]
    for i in range(start, end):
        o, c = bars[i][1], bars[i][4]
        if i > start:
            eq *= 1 + pos * (o / ref - 1)
        ref = o
        want = targets[i - 1] if i > start else 0
        if want != pos:
            if pos:
                eq *= 1 - cost
                trades.append(eq / entry_eq - 1)
            if want:
                entry_eq = eq
                eq *= 1 - cost
            pos = want
        eq *= 1 + pos * (c / ref - 1)
        ref = c
        held += pos != 0
        peak = max(peak, eq)
        mdd = max(mdd, 1 - eq / peak)
    if pos:
        eq *= 1 - cost
        trades.append(eq / entry_eq - 1)
    years = (bars[end - 1][0] - bars[start][0]) / YEAR_MS
    wins = [t for t in trades if t > 0]
    losses = [-t for t in trades if t <= 0]
    return {
        "return": eq - 1, "cagr": eq ** (1 / years) - 1 if years > 0.1 else float("nan"), "mdd": mdd,
        "trades": len(trades), "win": len(wins) / len(trades) if trades else 0.0,
        "pf": sum(wins) / sum(losses) if sum(losses) else float("inf"),
        "exposure": held / (end - start),
    }


def build_targets(bars, length=55, heikin=True, mode="1h+1d", allow_short=False):
    """mode: '1h'(1시간봉만), '1h+1d'(일봉 필터), '1d'(일봉만)"""
    sig, day = evaluate(bars, to_daily(bars), mode, length, heikin)
    pos, out = 0, []
    for s, d in zip(sig, day):
        pos = decide(pos, s, d, mode == "1h+1d", allow_short)
        out.append(pos)
    return out


def index_of(bars, year):
    ms = datetime(year, 1, 1, tzinfo=timezone.utc).timestamp() * 1000
    return next((i for i, b in enumerate(bars) if b[0] >= ms), len(bars))


def line(name, r):
    return (f"{name:<22} 수익 {r['return']*100:>8.1f}%  연 {r['cagr']*100:>6.1f}%  최대낙폭 {r['mdd']*100:>5.1f}%  "
            f"거래 {r['trades']:>4}  승률 {r['win']*100:>4.1f}%  손익비 {r['pf']:>4.2f}  보유 {r['exposure']*100:>3.0f}%")


def report(bars, length, heikin, cost, allow_short):
    first = index_of(bars, datetime.fromtimestamp(bars[0][0] / 1000, timezone.utc).year + 1)
    names = {"1h+1d": "1시간봉+일봉 필터", "1h": "1시간봉만", "1d": "일봉만"}
    rows = {m: build_targets(bars, length, heikin, m, allow_short) for m in names}
    rows["hold"] = [1] * len(bars)
    names["hold"] = "단순 보유"
    out = [f"기간 {datetime.fromtimestamp(bars[first][0]/1000, timezone.utc):%Y-%m-%d} ~ "
           f"{datetime.fromtimestamp(bars[-1][0]/1000, timezone.utc):%Y-%m-%d}, 편도 비용 {cost*100:.3f}%"
           f"{', 숏 포함' if allow_short else ', 롱 전용'}"]
    out += [line(names[m], run(bars, rows[m], cost, first)) for m in names]
    out.append("\n연도별 수익률(%)")
    y0 = datetime.fromtimestamp(bars[first][0] / 1000, timezone.utc).year
    y1 = datetime.fromtimestamp(bars[-1][0] / 1000, timezone.utc).year
    out.append(" " * 6 + "".join(f"{names[m]:>14}" for m in names))
    for y in range(y0, y1 + 1):
        a, b = index_of(bars, y), index_of(bars, y + 1)
        out.append(f"{y:<6}" + "".join(f"{run(bars, rows[m], cost, a, b)['return']*100:>16.1f}" for m in names))
    return "\n".join(out)
