#!/bin/sh
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
for file in daemon audio audio_position account bridge player native_player native_audio privilege util media_buttons am_route image_queue wheel_gate wheel_inputs volume_pause; do
    /usr/bin/node --check "$here/$file.js"
done
/usr/bin/node -e 'if(typeof require("/usr/lib/someip.node").buildProxy!=="function")throw new Error("SOME/IP addon is incompatible")'
/usr/bin/node --check "$here/image_worker.js"
/usr/bin/node --check "$here/image_formats.js"
/var/opt/mgu-python/current/bin/python3 -I -c 'import sys;sys.path.insert(0,sys.argv[1]);import backend,provider,transport,uplink_dns,wheel_gate_guard,flac_file;flac_file.library()' "$here"
