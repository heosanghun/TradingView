import argparse
import json

from . import backtest, config
from .data import history_1h


def show_signals(cfg):
    from .bot import kst, market_data
    from .strategy import evaluate, signals
    h, d = market_data(cfg["symbol"], cfg["signals"])
    _, day = evaluate(h, d, cfg["strategy"], cfg["hull_length"], cfg["heikin_ashi"])
    for name, bars in (("1시간봉", h), ("일봉", d)):
        trend, sig = signals(bars, cfg["hull_length"], cfg["heikin_ashi"])
        print(f"\n[{name}] 현재 추세: {'상승(초록)' if trend[-1] == 1 else '하락(빨강)'}, 최근 표시(한국시간):")
        for i in [i for i, x in enumerate(sig) if x][-8:]:
            print(f"  {kst(bars[i][0])}  {'AL-BUY  매수' if sig[i] == 1 else 'SAT-SELL 매도'}  종가 {bars[i][4]:,.1f}")
    print(f"\n지금 1시간봉 AL-BUY가 뜨면: {'매수함' if day[-1] == 1 or cfg['strategy'] != '1h+1d' else '매수하지 않음(일봉 하락)'}")


def main():
    ap = argparse.ArgumentParser(prog="hullbot", description="AL-BUY/SAT-SELL 신호 자동매매")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("signal", help="현재 추세와 최근 표시 확인")
    bt = sub.add_parser("backtest", help="과거 성과 확인")
    bt.add_argument("--source", choices=["binance", "bybit"], default="binance")
    bt.add_argument("--short", action="store_true", help="하락 표시에 공매도까지 하는 경우")
    bt.add_argument("--cost", type=float, help="편도 비용 비율(기본: 수수료+슬리피지)")
    sub.add_parser("learn", help="5분봉 지표 보조선 학습과 검증")
    r = sub.add_parser("run", help="자동매매 시작")
    r.add_argument("--once", action="store_true", help="한 번만 판단하고 종료")
    sub.add_parser("status", help="보유와 손익 확인")
    sub.add_parser("share", help="보기 전용 화면을 Cloudflare 터널로 외부에 공개")
    w = sub.add_parser("web", help="자체 트레이딩뷰(차트+자동매매) 실행")
    w.add_argument("--port", type=int, default=8790)
    w.add_argument("--no-browser", action="store_true")
    a = ap.parse_args()
    cfg = config.load()

    if a.cmd == "signal":
        show_signals(cfg)
    elif a.cmd == "backtest":
        cost = cfg["fee_rate"] + cfg["slippage_rate"] if a.cost is None else a.cost
        print(backtest.report(history_1h(a.source, cfg["symbol"], config.ROOT / "data"),
                              cfg["hull_length"], cfg["heikin_ashi"], cost, a.short))
    elif a.cmd == "learn":
        from . import learn
        print(learn.main(cfg, config.ROOT / "data"))
    elif a.cmd == "status":
        p = config.ROOT / "state" / f"{cfg['mode']}.json"
        print(json.dumps(json.loads(p.read_text(encoding="utf-8")), indent=2, ensure_ascii=False)
              if p.exists() else "아직 실행 기록이 없습니다")
    elif a.cmd == "share":
        from .share import share
        try:
            share()
        except KeyboardInterrupt:
            print("\n외부 접속을 닫았습니다.")
    elif a.cmd == "web":
        from .server import serve
        try:
            serve(cfg, a.port, not a.no_browser)
        except KeyboardInterrupt:
            print("\n종료했습니다. 다시 켜면 모의 계좌와 보유 상태를 이어서 씁니다.")
    else:
        from .bot import run
        if cfg["mode"] == "live" and input("실제 돈으로 매매합니다. 계속하려면 LIVE 를 입력하세요: ").strip() != "LIVE":
            raise SystemExit("취소했습니다")
        try:
            run(cfg, a.once)
        except KeyboardInterrupt:
            print("\n봇을 멈췄습니다. 보유 중인 코인은 그대로 남아 있습니다.")


main()
