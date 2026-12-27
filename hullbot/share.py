"""보기 전용 화면(8791)을 Cloudflare 임시 터널로 외부에 연다. 매매 화면(8790)은 연결하지 않는다."""
import re
import subprocess

from .config import ROOT
from .data import http_json

EXE = ROOT / "tools" / "cloudflared.exe"
LOCAL = "http://127.0.0.1:8791"


def share():
    if not EXE.exists():
        raise SystemExit(f"{EXE} 파일이 없습니다. github.com/cloudflare/cloudflared 공식 배포본을 받아 넣어 주세요")
    try:
        if not http_json(LOCAL + "/api/state", retries=1).get("readonly"):
            raise ValueError
    except Exception:
        raise SystemExit("보기 전용 화면이 열려 있지 않습니다. 먼저 '내 트레이딩뷰'를 실행하세요") from None
    saved = ROOT / "state" / "public_url.txt"
    p = subprocess.Popen([EXE, "tunnel", "--no-autoupdate", "--url", LOCAL], stderr=subprocess.PIPE, text=True,
                         encoding="utf-8", errors="replace")
    try:
        for line in p.stderr:
            m = re.search(r"https://[a-z0-9-]+\.trycloudflare\.com", line)
            if m:
                saved.write_text(m[0], encoding="utf-8")
                print(f"\n외부 주소(보기 전용): {m[0]}\n이 창을 닫으면 외부 접속이 끊깁니다. 다시 켜면 주소가 바뀝니다.\n", flush=True)
            elif " ERR " in line:
                print(line.rstrip(), flush=True)
    finally:
        p.terminate()
        saved.unlink(missing_ok=True)
    raise SystemExit("외부 연결이 끝났습니다")
