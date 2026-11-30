#!/bin/sh
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
/usr/bin/node --check "$here/daemon.js"
/usr/bin/node --check "$here/live_player.js"
test -x "$here/live-remux"
/usr/bin/node --check "$here/player_core.js"
/usr/bin/node --check "$here/buffering.js"
/usr/bin/node --check "$here/account.js"
/usr/bin/node --check "$here/handoff.js"
/usr/bin/node --check "$here/remote.js"
/usr/bin/node --max-http-header-size=65536 - "$here" <<'JS'
'use strict';
const fs = require('fs'), path = require('path'), os = require('os');
// Load the real firmware addon under the service runtime; do not connect or take audio.
const someip = require('/usr/lib/someip.node');
if (typeof someip.buildProxy !== 'function') throw new Error('SOME/IP buildProxy missing');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vkvideo-check-'));
function remove(file) {
    if (fs.lstatSync(file).isDirectory()) {
        fs.readdirSync(file).forEach(name => remove(path.join(file, name)));
        fs.rmdirSync(file);
    } else fs.unlinkSync(file);
}
try {
    const d = require(path.join(process.argv[2], 'daemon')).create({ root: root, wireguardInstalled: false,
        player: { noSetuid: true, log: () => {} }, backend: () => Promise.resolve([]) });
    d.snapshot();
    d.account.close();
    console.log('VDrive runtime: ' + process.version + ', SOME/IP ABI ' + process.versions.modules + ', create OK');
} finally { remove(root); }
process.exit(0);
JS
/var/opt/jap-node22/current/bin/node --check "$here/thumb_worker.js"
/var/opt/jap-node22/current/bin/node -e 'require(process.argv[1])' "$here/thumb.js"
/var/opt/mgu-python/current/bin/python3 -I -c 'import os,sys;sys.path.insert(0,sys.argv[1]);import backend,mp4,transport,streaming,vfetch,catalog,vk_auth,vk_live_fetch,live_windows;assert os.path.isfile(os.path.join(sys.argv[1],"ytdec"))' "$here"
