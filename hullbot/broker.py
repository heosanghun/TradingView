"""주문 실행. PaperBroker는 모의 체결, BybitBroker는 Bybit v5 현물 시장가 주문.

두 브로커 모두 market(side, amount, link_id)가 Fill을 돌려준다.
amount는 매수면 USDT 금액, 매도면 코인 수량이다.
"""
import hashlib
import hmac
import http.client
import json
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import namedtuple
from decimal import ROUND_DOWN, Decimal

from .data import http_json

Fill = namedtuple("Fill", "qty price usdt")  # 수수료를 뺀 실제 코인 수량, 평균가, 실제 USDT 증감(양수)
HOSTS = {"demo": "https://api-demo.bybit.com", "live": "https://api.bybit.com"}
DUPLICATE_ID = {170141, 110072}  # 같은 orderLinkId가 이미 접수됨
NETWORK = (OSError, http.client.HTTPException, ValueError)
FINAL = {"Filled", "PartiallyFilledCanceled", "Cancelled", "Rejected", "Deactivated"}


class Rejected(Exception):
    """거래소가 주문을 확실히 거절했다(체결 없음)."""


class NothingToSell(Rejected):
    """봇이 샀던 코인이 지갑에 (거의) 없다. 사용자가 직접 팔았거나 옮긴 경우다."""


class Uncertain(Exception):
    """주문이 접수됐는지 알 수 없다. 같은 link_id로 다시 확인해야 한다."""


def last_price(symbol):
    r = http_json("https://api.bybit.com/v5/market/tickers", {"category": "spot", "symbol": symbol})
    return float(r["result"]["list"][0]["lastPrice"])


def best_price(symbol, side):
    """지금 시장가로 사거나 팔 때 만나는 호가. 매수는 최우선 매도호가, 매도는 최우선 매수호가."""
    r = http_json("https://api.bybit.com/v5/market/tickers", {"category": "spot", "symbol": symbol})
    return float(r["result"]["list"][0]["ask1Price" if side == "Buy" else "bid1Price"])


def floor_to(x, step):
    step = Decimal(str(step))
    return (Decimal(str(x)) / step).to_integral_value(ROUND_DOWN) * step


class PaperBroker:
    """내장 모의 거래소. 실제 호가에 슬리피지와 수수료를 더해 체결한다. API 키가 필요 없다."""
    def __init__(self, cfg, price=best_price):
        self.cfg, self.price = cfg, price

    def buy_budget(self, state):
        return state["paper_cash"]

    def market(self, side, amount, link_id):
        fee, slip = self.cfg["fee_rate"], self.cfg["slippage_rate"]
        p = self.price(self.cfg["symbol"], side)
        if side == "Buy":
            p *= 1 + slip
            return Fill(amount / p * (1 - fee), p, amount)
        p *= 1 - slip
        return Fill(amount, p, amount * p * (1 - fee))

    def lookup(self, link_id):
        return None  # 모의 체결은 즉시 끝나므로 미확인 주문이 남지 않는다


class BybitBroker:
    def __init__(self, cfg, key, secret):
        self.cfg, self.key, self.secret = cfg, key, secret
        self.host = HOSTS[cfg["mode"]]
        self.symbol = cfg["symbol"]
        self.coin = self.symbol[:-4]
        server = http_json("https://api.bybit.com/v5/market/time")["time"]
        self.offset = server - int(time.time() * 1000)
        info = http_json("https://api.bybit.com/v5/market/instruments-info",
                         {"category": "spot", "symbol": self.symbol})["result"]["list"][0]
        self.lot = info["lotSizeFilter"]

    def _call(self, method, path, params):
        ts, window = str(int(time.time() * 1000) + self.offset), "10000"
        query = urllib.parse.urlencode(params) if method == "GET" else ""
        body = json.dumps(params) if method == "POST" else ""
        sign = hmac.new(self.secret.encode(), (ts + self.key + window + query + body).encode(), hashlib.sha256)
        req = urllib.request.Request(
            self.host + path + ("?" + query if query else ""), data=body.encode() or None, method=method,
            headers={"X-BAPI-API-KEY": self.key, "X-BAPI-TIMESTAMP": ts, "X-BAPI-RECV-WINDOW": window,
                     "X-BAPI-SIGN": sign.hexdigest(), "Content-Type": "application/json",
                     "User-Agent": "hullbot/1.0"})
        with urllib.request.urlopen(req, timeout=15) as r:
            return json.load(r)

    def _get(self, path, params):
        r = self._call("GET", path, params)
        if r["retCode"] != 0:
            raise RuntimeError(f"Bybit 조회 오류 {r['retCode']}: {r['retMsg']}")
        return r["result"]

    def balance(self, coin):
        accounts = self._get("/v5/account/wallet-balance", {"accountType": "UNIFIED", "coin": coin})["list"]
        for c in (accounts[0]["coin"] if accounts else []):
            if c["coin"] == coin:
                return max(0.0, float(c["walletBalance"] or 0) - float(c.get("locked") or 0)
                           - float(c.get("spotBorrow") or 0))
        return 0.0

    def buy_budget(self, state):
        return self.balance("USDT")

    def market(self, side, amount, link_id):
        if side == "Buy":
            unit, qty = "quoteCoin", floor_to(amount, "0.01")
            if qty < Decimal(self.lot["minOrderAmt"]):
                raise Rejected(f"주문 금액 {qty} USDT가 최소 금액보다 작습니다")
        else:
            unit = "baseCoin"
            qty = floor_to(min(amount, self.balance(self.coin)), self.lot["basePrecision"])
            if float(qty) * last_price(self.symbol) < float(self.lot["minOrderAmt"]):
                raise NothingToSell(f"매도 수량 {qty} {self.coin}이 최소 금액보다 작습니다")
        order = {"category": "spot", "symbol": self.symbol, "side": side, "orderType": "Market",
                 "qty": format(qty, "f"), "marketUnit": unit, "orderLinkId": link_id, "isLeverage": 0}
        try:
            r = self._call("POST", "/v5/order/create", order)
        except NETWORK as e:
            raise Uncertain(f"주문 응답을 받지 못함: {e}") from e
        for _ in range(10):
            try:
                fill = self.lookup(link_id)
            except Uncertain:
                pass  # 접수됐지만 아직 진행 중이거나 조회 실패
            else:
                if fill:
                    return fill
                # 10000/10016: 서버 시간초과·내부 오류라 접수 여부가 불확실하다
                if r["retCode"] not in {0, 10000, 10016} | DUPLICATE_ID:
                    raise Rejected(f"{r['retCode']}: {r['retMsg']}")
            time.sleep(1)
        raise Uncertain("주문 결과가 아직 확인되지 않음")

    def lookup(self, link_id):
        """link_id 주문이 끝났으면 Fill, 접수 기록이 없으면 None. 진행 중이면 Uncertain, 체결 없이 끝났으면 Rejected."""
        q = {"category": "spot", "symbol": self.symbol, "orderLinkId": link_id}
        try:
            found = (self._get("/v5/order/realtime", q)["list"] or self._get("/v5/order/history", q)["list"])
        except NETWORK + (RuntimeError,) as e:
            raise Uncertain(f"주문 조회 실패: {e}") from e
        if not found:
            return None
        o = found[0]
        if o["orderStatus"] not in FINAL:
            raise Uncertain(f"주문 진행 중({o['orderStatus']})")
        qty, value = float(o["cumExecQty"] or 0), float(o["cumExecValue"] or 0)
        if qty == 0:
            raise Rejected(f"체결 없이 종료됨({o['orderStatus']}, {o.get('rejectReason', '')})")
        fees = o.get("cumFeeDetail") or {}
        fees = json.loads(fees) if isinstance(fees, str) else fees
        coin_fee, usdt_fee = float(fees.get(self.coin, 0)), float(fees.get("USDT", 0))
        buy = o["side"] == "Buy"
        return Fill(qty - coin_fee if buy else qty, value / qty, value + usdt_fee if buy else value - usdt_fee)
