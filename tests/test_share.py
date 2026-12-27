import subprocess
import sys
import time
import unittest

CHILD = "import time; time.sleep(60)"
PARENT = f"""
import subprocess, sys, time
from hullbot.share import die_with_me
p = subprocess.Popen([sys.executable, "-c", {CHILD!r}])
job = die_with_me(p)
print(p.pid, flush=True)
time.sleep(60)
"""


def alive(pid):
    out = subprocess.run(["tasklist", "/FI", f"PID eq {pid}", "/NH"], capture_output=True, text=True, errors="replace")
    return str(pid) in out.stdout


class Tunnel(unittest.TestCase):
    def test_child_dies_when_parent_is_killed(self):
        parent = subprocess.Popen([sys._base_executable, "-c", PARENT], stdout=subprocess.PIPE, text=True)
        self.addCleanup(parent.stdout.close)
        pid = int(parent.stdout.readline())
        self.assertTrue(alive(pid))
        parent.kill()
        parent.wait()
        for _ in range(20):
            if not alive(pid):
                return
            time.sleep(0.2)
        self.fail("부모가 강제 종료됐는데 자식이 남아 있음")


if __name__ == "__main__":
    unittest.main()
