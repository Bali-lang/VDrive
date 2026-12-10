"""Host fixture: expose the opened inode through a real mediaengine /proc FD."""
import ctypes
import json
import os
import sys

ctypes.CDLL(None).prctl(15, b"mediaengine", 0, 0, 0)
descriptor = None
for line in sys.stdin:
    request = json.loads(line)
    if descriptor is not None:
        os.close(descriptor)
        descriptor = None
    if request.get("path"):
        descriptor = os.open(request["path"], os.O_RDONLY)
    print(json.dumps({"ok": True}), flush=True)
