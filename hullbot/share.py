"""보기 전용 화면(8791)을 Cloudflare 임시 터널로 외부에 연다. 매매 화면(8790)은 연결하지 않는다."""
import ctypes
import logging
import re
import subprocess
import time
from ctypes import wintypes
from logging.handlers import RotatingFileHandler

from .config import ROOT
from .data import http_json

EXE = ROOT / "tools" / "cloudflared.exe"
LOCAL = "http://127.0.0.1:8791"
SAVED = ROOT / "state" / "public_url.txt"
log = logging.getLogger("hullbot.share")


def viewer_ready():
    try:
        return http_json(LOCAL + "/api/state", retries=1).get("readonly") is True
    except Exception:
        return False


def die_with_me(process):
    """이 프로그램이 강제로 꺼져도 자식 프로세스가 남지 않게 한다(Windows Job Object). 돌려준 핸들을 들고 있어야 한다."""
    class Limits(ctypes.Structure):  # JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        _fields_ = [("times", ctypes.c_int64 * 2), ("flags", wintypes.DWORD), ("sizes", ctypes.c_size_t * 2),
                    ("active", wintypes.DWORD), ("affinity", ctypes.c_size_t), ("priority", wintypes.DWORD * 2),
                    ("io", ctypes.c_uint64 * 6), ("memory", ctypes.c_size_t * 4)]

    k = ctypes.WinDLL("kernel32", use_last_error=True)
    k.CreateJobObjectW.restype = wintypes.HANDLE
    k.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    k.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    job, info = k.CreateJobObjectW(None, None), Limits(flags=0x2000)  # KILL_ON_JOB_CLOSE
    if not (job and k.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info))
            and k.AssignProcessToJobObject(job, int(process._handle))):
        process.kill()
        raise ctypes.WinError(ctypes.get_last_error())
    return job


def tunnel():
    """터널을 열고 끊길 때까지 기다린다."""
    p = subprocess.Popen([EXE, "tunnel", "--no-autoupdate", "--url", LOCAL], stderr=subprocess.PIPE, text=True,
                         encoding="utf-8", errors="replace", creationflags=subprocess.CREATE_NO_WINDOW)
    job = die_with_me(p)
    try:
        for line in p.stderr:
            m = re.search(r"https://[a-z0-9-]+\.trycloudflare\.com", line)
            if m:
                SAVED.write_text(m[0], encoding="utf-8")
                log.info("외부 주소(보기 전용): %s", m[0])
            elif " ERR " in line:
                log.warning("%s", line.rstrip())
    finally:
        p.terminate()
        ctypes.WinDLL("kernel32").CloseHandle(wintypes.HANDLE(job))
        SAVED.unlink(missing_ok=True)


def share():
    """끊기면 다시 연다. 다시 열 때마다 주소가 바뀐다."""
    (ROOT / "logs").mkdir(exist_ok=True)
    SAVED.parent.mkdir(exist_ok=True)
    for h in (logging.StreamHandler(),
              RotatingFileHandler(ROOT / "logs" / "share.log", maxBytes=1_000_000, backupCount=1, encoding="utf-8")):
        h.setFormatter(logging.Formatter("%(asctime)s %(message)s", "%Y-%m-%d %H:%M:%S"))
        log.addHandler(h)
    log.setLevel(logging.INFO)
    if not EXE.exists():
        raise SystemExit(f"{EXE} 파일이 없습니다. github.com/cloudflare/cloudflared 공식 배포본을 받아 넣어 주세요")
    SAVED.unlink(missing_ok=True)
    waiting = False
    while True:
        if viewer_ready():
            waiting = False
            tunnel()
            log.warning("외부 연결이 끊겨 10초 뒤 다시 엽니다")
        elif not waiting:
            waiting = True
            log.info("보기 전용 화면을 기다립니다. '내 트레이딩뷰'가 켜지면 연결합니다")
        time.sleep(10)
