"""config.json 과 .env 읽기."""
import json
import os
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

AI_STRATEGIES = ("5m+ai", "5m-ai")  # AL-BUY마다 AI가 확인 / AI가 매수와 매도를 모두 결정
STRATEGIES = (*AI_STRATEGIES, "5m+lines", "5m", "1h+1d", "1h", "1d")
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
    "ai_model": "moonshotai/kimi-k3.1-pro",
    "ai_effort": "high",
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
    if cfg["strategy"] in AI_STRATEGIES and cfg["mode"] == "live":
        raise ValueError("엔비디아 무료 API는 시험용으로만 허용되어 실거래에는 AI 규칙을 쓸 수 없습니다")
    if cfg["strategy"] in AI_STRATEGIES and not (cfg["heikin_ashi"] and cfg["hull_length"] == 55):
        raise ValueError("AI 규칙은 하이킨아시, Hull 55 기준입니다")
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", str(cfg["ai_model"]), re.ASCII):
        raise ValueError("ai_model은 moonshotai/kimi-k3.1-pro 같은 모델 이름이어야 합니다")
    if cfg["ai_effort"] not in ("low", "high", "max"):
        raise ValueError("ai_effort는 low, high, max 중 하나여야 합니다")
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


def read_env(path=None):
    path, env = Path(path or ROOT / ".env"), {}
    if path.exists():
        for ln in path.read_text(encoding="utf-8-sig").splitlines():
            if "=" in ln and not ln.lstrip().startswith("#"):
                k, v = ln.split("=", 1)
                env[k.strip()] = v.strip().strip("\"'")
    return env


def write_env(name, value, path=None):
    """.env의 한 항목만 바꾼다. value가 None이면 지운다."""
    path = Path(path or ROOT / ".env")
    lines = path.read_text(encoding="utf-8-sig").splitlines() if path.exists() else []
    lines = [ln for ln in lines if ln.split("=", 1)[0].strip() != name]
    if value is not None:
        lines.append(f"{name}={value}")
    tmp = path.with_name(".env.tmp")
    tmp.write_text("".join(ln + "\n" for ln in lines), encoding="utf-8")
    os.replace(tmp, path)


def api_keys(path=None):
    env = read_env(path)
    key, secret = env.get("BYBIT_API_KEY"), env.get("BYBIT_API_SECRET")
    if not key or not secret:
        raise ValueError(".env 파일에 BYBIT_API_KEY와 BYBIT_API_SECRET을 넣어 주세요 (.env.example 참고)")
    return key, secret
