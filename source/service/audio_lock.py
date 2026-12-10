#!/usr/bin/env python3
"""Hold a cooperative audio flock until the parent closes stdin (no leases)."""
import fcntl
import os
import stat
import sys
import time


def main():
    destination, seconds = sys.argv[1:]
    limit = time.monotonic() + float(seconds)
    descriptor = os.open(destination, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
            raise RuntimeError("Invalid audio lock")
        while True:
            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= limit:
                    return 75
                time.sleep(0.025)
        print("locked", flush=True)
        while sys.stdin.buffer.read(4096):
            pass
        return 0
    finally:
        os.close(descriptor)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        print("audio lock unavailable", file=sys.stderr)
        raise SystemExit(74)
