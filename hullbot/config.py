"""config.json 과 .env 읽기."""
import json
import os
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

STRATEGIES = ("5m+lines", "5m", "1h+1d", "1h", "1d")
DEFAULTS = {
    "mode": "paper",
    "symbol": "BTCUSDT",
    "signals": "usd",
    "strategy": "1h+1d",
    "hull_length": 55,
    "heikin_ashi": True,
    "order_usdt": 100,
    "max_loss_usdt": 30,
    "max_signal_age_hours": 2,
    "paper_balance_usdt": 1000,
    "fee_rate": 0.001,
    "slippage_rate": 0.0002,
}


def load(path=None):
    path = Path(path or ROOT / "config.json")
    user = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    return validate(user)


def validate(user):
    unknown = set(user) - set(DEFAULTS)
    if unknown:
        raise ValueError(f"config.json에 알 수 없는 항목: {', '.join(sorted(unknown))}")
    cfg = {**DEFAULTS, **user}
    if cfg["mode"] not in ("paper", "demo", "live"):
        raise ValueError("mode는 paper, demo, live 중 하나여야 합니다")
    if cfg["strategy"] not in STRATEGIES:
        raise ValueError(f"strategy는 {', '.join(STRATEGIES)} 중 하나여야 합니다")
    if cfg["strategy"] == "5m+lines" and not (cfg["heikin_ashi"] and cfg["hull_length"] == 55):
        raise ValueError("보조선 학습은 하이킨아시, Hull 55 기준입니다")
    if not cfg["symbol"].endswith("USDT"):
        raise ValueError("symbol은 BTCUSDT처럼 USDT로 끝나야 합니다")
    if cfg["signals"] not in ("usd", "bybit"):
        raise ValueError("signals는 usd(달러 시세, 트레이딩뷰 BTCUSD와 같음)나 bybit이어야 합니다")
    if cfg["signals"] == "usd" and cfg["symbol"] != "BTCUSDT":
        raise ValueError("BTCUSDT가 아니면 config.json의 signals를 bybit으로 바꾸세요")
    names = {"order_usdt": "1회 매수 금액", "max_loss_usdt": "손실 한도", "paper_balance_usdt": "시작 금액",
             "hull_length": "hull_length"}
    for k, name in names.items():
        if isinstance(cfg[k], bool) or not isinstance(cfg[k], (int, float)) or not 0 < cfg[k] < 1e12:
            raise ValueError(f"{name}: 0보다 큰 숫자를 입력하세요")
    return cfg


def save(changes, path=None):
    """config.json의 일부 항목만 바꿔 저장하고 전체 설정을 돌려준다."""
    path = Path(path or ROOT / "config.json")
    user = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    user.update(changes)
    cfg = validate(user)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(user, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp, path)
    return cfg


def api_keys(path=None):
    path = Path(path or ROOT / ".env")
    env = {}
    if path.exists():
        for ln in path.read_text(encoding="utf-8-sig").splitlines():
            if "=" in ln and not ln.lstrip().startswith("#"):
                k, v = ln.split("=", 1)
                env[k.strip()] = v.strip().strip("\"'")
    key, secret = env.get("BYBIT_API_KEY"), env.get("BYBIT_API_SECRET")
    if not key or not secret:
        raise ValueError(".env 파일에 BYBIT_API_KEY와 BYBIT_API_SECRET을 넣어 주세요 (.env.example 참고)")
    return key, secret
