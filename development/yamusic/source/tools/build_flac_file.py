#!/usr/bin/env python3
"""Build the file-only FLAC decoder and enforce the MGU's glibc ABI floor."""
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import subprocess

ROOT = Path(__file__).resolve().parents[1]
output = ROOT / 'service/vendor/libymflacfile.so'
command = shlex.split(os.environ.get('YM_FLAC_CC', 'gcc')) + [
    '-std=c11', '-O2', '-fPIC', '-shared', '-march=x86-64', '-mtune=generic',
    '-ffile-prefix-map=' + str(ROOT) + '=yamusic-source', '-Wl,-z,relro,-z,now',
    '-Wl,--as-needed', '-Wl,--build-id=none', '-o', str(output),
    str(ROOT / 'service/native/flac_file.c'), '-lm']
subprocess.run(command, check=True)
abi = subprocess.check_output([os.environ.get('YM_FLAC_READELF', 'readelf'), '-V', str(output)], text=True)
versions = set(re.findall(r'GLIBC_(\d+\.\d+)', abi))
assert versions and all(tuple(map(int, v.split('.'))) <= (2, 27) for v in versions), versions
print(json.dumps(dict(file=str(output), bytes=output.stat().st_size,
                     sha256=hashlib.sha256(output.read_bytes()).hexdigest(), glibc=sorted(versions))))
