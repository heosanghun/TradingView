"""5분봉 지표 보조선 학습.

AL-BUY가 뜬 순간의 보조선 상태로 '그 매매(다음 SAT-SELL까지)의 수익률'을 예측하는 회귀 모델이다.
학습 2022~2024, 기준점 선택 2025, 최종 시험 2026. 시험 구간은 학습과 선택에 쓰지 않는다.
"""
import json
from bisect import bisect_right
from datetime import datetime, timezone
from math import isnan, sqrt
from pathlib import Path

from .data import DAY, HOUR, MIN5, history_5m, resample
from .indicators import flips, heikin_ashi, hull_trend
from .lines import features
from .strategy import signals, trend_at

MODEL = Path(__file__).with_name("model_5m.json")
TRAIN_END, VALID_END = 2024, 2025
KEEP = (1.0, 0.5, 0.3, 0.2, 0.1, 0.05)  # 점수가 높은 순으로 남길 매수 표시 비율
NAMES = {
    "bb_pos": "볼린저 안 위치", "bb_width": "볼린저 폭", "mid_slope": "볼린저 중심선 기울기",
    "mid_gap": "중심선과 거리", "hull_depth": "Hull과 거리", "ut": "UT Bot 색", "swing_low": "저점(HL/LL)",
    "swing_high": "고점(HH/LH)", "stoch_k": "스토캐스틱 K", "stoch_gap": "스토캐스틱 K-D", "volume": "거래량",
    "h1": "1시간봉 추세", "d1": "일봉 추세",
}


def table(bars, h1, d1, length=55, heikin=True):
    """(5분봉 신호, 5분봉 추세, 보조선 값 열). 봇과 학습이 함께 쓴다. h1, d1은 (봉, 추세)."""
    ha = heikin_ashi(bars) if heikin else bars
    trend = hull_trend([b[4] for b in ha], length)
    cols = features(ha, [b[4] for b in bars])
    cols["h1"] = trend_at(bars, MIN5, h1[0], HOUR, h1[1])
    cols["d1"] = trend_at(bars, MIN5, d1[0], DAY, d1[1])
    return flips(trend), trend, cols


def trades(bars, sig, cols):
    """AL-BUY마다 (진입 봉 시각, 비용 전 수익률, 보조선 값). 체결은 다음 봉 시가."""
    out, at = [], None
    for i in range(len(bars) - 1):
        if sig[i] == 1:
            at = i
        elif sig[i] == -1 and at is not None:
            x = {k: v[at] for k, v in cols.items()}
            if not any(isnan(v) for v in x.values()):
                out.append((bars[at][0], bars[i + 1][1] / bars[at + 1][1] - 1, x))
            at = None
    return out


def bin_edges(rows):
    out = {}
    for k in NAMES:
        v = sorted(r[2][k] for r in rows)
        kinds = sorted(set(v))
        out[k] = kinds[1:] if len(kinds) <= 3 else sorted({v[len(v) * q // 5] for q in range(1, 5)})
    return out


def solve(a, b):
    """가우스 소거법."""
    n = len(b)
    m = [row[:] + [y] for row, y in zip(a, b)]
    for i in range(n):
        p = max(range(i, n), key=lambda r: abs(m[r][i]))
        m[i], m[p] = m[p], m[i]
        for r in range(i + 1, n):
            f = m[r][i] / m[i][i]
            if f:
                m[r] = [x - f * y for x, y in zip(m[r], m[i])]
    x = [0.0] * n
    for i in reversed(range(n)):
        x[i] = (m[i][n] - sum(m[i][j] * x[j] for j in range(i + 1, n))) / m[i][i]
    return x


def fit(rows, penalty):
    """보조선마다 구간별 가산점을 두는 능형 회귀. 표본이 적은 구간의 점수는 0으로 끌어당긴다."""
    edges = bin_edges(rows)
    start, n = {}, 0
    for k in NAMES:
        start[k], n = n, n + len(edges[k]) + 1
    hot = [[start[k] + bisect_right(edges[k], r[2][k]) for k in NAMES] for r in rows]
    mean = sum(r[1] for r in rows) / len(rows)
    a, b = [[0.0] * n for _ in range(n)], [0.0] * n
    for idx, r in zip(hot, rows):
        for i in idx:
            b[i] += r[1] - mean
            for j in idx:
                a[i][j] += 1
    for i in range(n):
        a[i][i] += penalty
    w = solve(a, b)
    return {"mean": mean, "edges": edges,
            "points": {k: w[start[k]:start[k] + len(edges[k]) + 1] for k in NAMES}}


def parts(model, x):
    return {k: model["points"][k][bisect_right(model["edges"][k], x[k])] for k in NAMES}


def score(model, x):
    """이 매수 표시로 샀을 때 예상되는 수익률(비용 전). 계산할 봉이 모자라면 None."""
    if any(isnan(v) for v in x.values()):
        return None
    return model["mean"] + sum(parts(model, x).values())


def reasons(model, x, n=2):
    """점수를 가장 많이 움직인 보조선 이름과 방향."""
    top = sorted(parts(model, x).items(), key=lambda p: -abs(p[1]))[:n]
    return ", ".join(f"{NAMES[k]} {'+' if v >= 0 else '-'}" for k, v in top)


def year(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).year


def summary(rets, cost):
    """매매를 이어서 했을 때의 성적(편도 비용 cost)."""
    eq, peak, mdd = 1.0, 1.0, 0.0
    net = [(1 + r) * (1 - cost) ** 2 - 1 for r in rets]
    for r in net:
        eq *= 1 + r
        peak = max(peak, eq)
        mdd = max(mdd, 1 - eq / peak)
    n = len(net)
    avg = sum(net) / n if n else 0.0
    sd = sqrt(sum((r - avg) ** 2 for r in net) / (n - 1)) if n > 1 else 0.0
    return {"trades": n, "avg_gross": sum(rets) / n if n else 0.0, "avg_net": avg,
            "error": sd / sqrt(n) if n else 0.0, "win": sum(r > 0 for r in net) / n if n else 0.0,
            "return": eq - 1, "mdd": mdd}


def correlation(x, y):
    mx, my = sum(x) / len(x), sum(y) / len(y)
    top = sum((a - mx) * (b - my) for a, b in zip(x, y))
    return top / sqrt(sum((a - mx) ** 2 for a in x) * sum((b - my) ** 2 for b in y) or 1)


def dataset(bars, length=55):
    end = bars[-1][0] + MIN5
    big = []
    for step in (HOUR, DAY):
        hb = [b for b in resample(bars, step) if b[0] + step <= end]
        big.append((hb, signals(hb, length)[0]))
    sig, _, cols = table(bars, *big, length)
    return trades(bars, sig, cols)


def train(rows, cost):
    tr = [r for r in rows if year(r[0]) <= TRAIN_END]
    va = [r for r in rows if TRAIN_END < year(r[0]) <= VALID_END]
    te = [r for r in rows if year(r[0]) > VALID_END]
    # 벌점은 학습 구간 안에서만 고른다(앞부분으로 학습, 마지막 해로 확인)
    early, late = [r for r in tr if year(r[0]) < TRAIN_END], [r for r in tr if year(r[0]) == TRAIN_END]
    def quality(p):
        m = fit(early, p)
        return correlation([score(m, r[2]) for r in late], [r[1] for r in late])
    penalty = max((100, 300, 1000, 3000), key=quality)
    model = fit(tr, penalty)
    ranked = sorted((score(model, r[2]) for r in tr), reverse=True)
    choices = []
    for keep in KEEP:
        cut = ranked[int(len(ranked) * keep) - 1] if keep < 1 else -1.0
        choices.append((keep, cut, summary([r[1] for r in va if score(model, r[2]) >= cut], cost)))
    keep, cut, _ = max((c for c in choices if c[2]["trades"] >= 100), key=lambda c: c[2]["avg_net"])
    model.update(penalty=penalty, keep=keep, cut=cut, cost=cost, results={
        name: {"all": summary([r[1] for r in part], cost),
               "learned": summary([r[1] for r in part if score(model, r[2]) >= cut], cost),
               "correlation": correlation([score(model, r[2]) for r in part], [r[1] for r in part])}
        for name, part in (("train", tr), ("valid", va), ("test", te))})
    return model, choices


def report(model, choices):
    show = lambda r: (f"매매 {r['trades']:>5}회  1회 평균 {r['avg_gross']*100:+.3f}% (비용 뒤 {r['avg_net']*100:+.3f}% "
                      f"±{r['error']*100:.3f})  이익 비율 {r['win']*100:4.1f}%  누적 {r['return']*100:+7.1f}%  최대낙폭 {r['mdd']*100:5.1f}%")
    out = [f"편도 비용 {model['cost']*100:.2f}%, 벌점 {model['penalty']}", "\n[2025년 검증] 점수 상위 비율별"]
    out += [f"  상위 {k*100:>3.0f}%  {show(r)}" for k, _, r in choices]
    out.append(f"  -> 선택: 상위 {model['keep']*100:.0f}% (예상 수익률 {model['cut']*100:+.3f}% 이상)")
    for name, ko in (("train", "2022~2024 학습"), ("valid", "2025 검증"), ("test", "2026 최종 시험")):
        r = model["results"][name]
        out += [f"\n[{ko}] 예측과 실제의 상관 {r['correlation']:+.3f}", f"  표시 전부    {show(r['all'])}",
                f"  보조선 통과  {show(r['learned'])}"]
    return "\n".join(out)


def load(path=MODEL):
    return json.loads(Path(path).read_text(encoding="utf-8")) if Path(path).exists() else None


def main(cfg, folder):
    bars = history_5m(cfg["symbol"], folder)
    model, choices = train(dataset(bars), cfg["fee_rate"] + cfg["slippage_rate"])
    MODEL.write_text(json.dumps(model, indent=1, ensure_ascii=False), encoding="utf-8")
    return report(model, choices)
