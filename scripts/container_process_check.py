"""Check real orphan reaping inside a running Linux application container."""
import subprocess
import sys

PROBE = r'''
import json, pathlib, subprocess, time
child = "import os,time; p=os.fork(); os._exit(0) if p else None; time.sleep(0.2); os._exit(0)"
for _ in range(20):
    subprocess.run(["python3", "-c", child], check=True)
def zombies():
    count = 0
    for path in pathlib.Path("/proc").glob("[0-9]*/stat"):
        try:
            count += path.read_text().rsplit(") ", 1)[1].split()[0] == "Z"
        except (FileNotFoundError, ProcessLookupError):
            pass
    return count
time.sleep(0.5)
deadline = time.monotonic() + 5
while zombies() and time.monotonic() < deadline:
    time.sleep(0.1)
count = zombies()
print(json.dumps({"orphans": 20, "zombies": count}))
if count:
    raise SystemExit("Container is not reaping orphaned processes")
'''


def check_container(container, run=None):
    args = ["docker", "exec", container, "python3", "-c", PROBE]
    if run:
        return run(args)
    return subprocess.check_output(args, text=True, timeout=15)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python3 scripts/container_process_check.py CONTAINER")
    print(check_container(sys.argv[1]).strip())
