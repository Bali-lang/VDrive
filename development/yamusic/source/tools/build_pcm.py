#!/usr/bin/env python3
"""Build the tiny native codec against the MGU-compatible glibc 2.27 sysroot."""
import json
import os
from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parents[1]
sysroot = Path(os.environ.get('MGU_SYSROOT', '/tmp/vk034-build/sysroot'))
gcc = sysroot / 'usr/bin/x86_64-linux-gnu-gcc-7'
src = ROOT / 'service/vendor/libsamplerate'
out = ROOT / 'service/vendor/libympcm.so'
command = [str(gcc), '--sysroot=' + str(sysroot), '-B' + str(sysroot / 'usr/lib/gcc/x86_64-linux-gnu/7/'),
           '-B' + str(sysroot / 'usr/bin/'), '-I' + str(src), '-DHAVE_STDBOOL_H=1', '-DENABLE_SINC_FAST_CONVERTER=1',
           '-DPACKAGE="libsamplerate"', '-DVERSION="0.2.2"', '-O2', '-fPIC', '-shared', '-std=c11', '-D_DEFAULT_SOURCE',
           '-Wl,-z,relro,-z,now', '-Wl,--as-needed', '-o', str(out), str(ROOT / 'service/native/pcm_codec.c')]
command += [str(src / n) for n in ['samplerate.c', 'src_sinc.c', 'src_linear.c', 'src_zoh.c']]
command += ['-L' + str(sysroot / 'lib/x86_64-linux-gnu'), '-L' + str(sysroot / 'usr/lib/x86_64-linux-gnu'), '-lm']
env = dict(os.environ, LD_LIBRARY_PATH=str(sysroot / 'usr/lib/x86_64-linux-gnu'))
subprocess.run(command, check=True, env=env)
abi = subprocess.check_output([str(sysroot / 'usr/bin/x86_64-linux-gnu-readelf'), '-V', str(out)], text=True, env=env)
versions = set(re.findall(r'GLIBC_(\d+\.\d+)', abi))
assert all(tuple(map(int, v.split('.'))) <= (2, 27) for v in versions), versions
print(json.dumps({'file': str(out), 'bytes': out.stat().st_size, 'glibc': sorted(versions)}))
