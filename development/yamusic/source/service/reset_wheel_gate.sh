#!/bin/sh
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
/var/opt/mgu-python/current/bin/python3 -I "$here/wheel_gate_guard.py" reset
