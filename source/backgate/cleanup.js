'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// Migration only. The Store removes the old declared unit and HMI drop-in.
// This script never changes HMI, another tool's preload, or account data.
const fs = require('fs'), path = require('path');

function loaded(proc) {
    let names;
    try { names = fs.readdirSync(proc); } catch (error) { return false; }
    return names.some(name => {
        if (!/^\d+$/.test(name)) return false;
        try {
            if (/^HmiMain3D\s*$/.test(fs.readFileSync(path.join(proc, name, 'comm'), 'utf8')) &&
                fs.readFileSync(path.join(proc, name, 'maps'), 'utf8').indexOf('vkride-back.so') >= 0) return true;
            // The Store may defer stopping an old checker until recmgr knows it.
            return /\/maga-vkvideo-back\/[^\x00]*\/guard\.js\x00check(?:\x00|$)/.test(
                fs.readFileSync(path.join(proc, name, 'cmdline'), 'utf8'));
        } catch (error) { return false; }
    });
}

function cleanup(options) {
    const base = options && options.base || '';
    const at = absolute => base ? path.join(base, absolute.slice(1)) : absolute;
    // Fail visibly if the installer left the old persistent hook in place.
    // /etc is read-only on MGU; the Store owns its declared-file removal.
    ['/etc/systemd/system/hmi.service.d/zzzz-vkvideo-back.conf',
        '/etc/systemd/system/maga-vkvideo-back-check.service'].forEach(file => {
        if (fs.existsSync(at(file))) throw new Error('The Store has not removed ' + file);
    });
    const files = [
        '/run/maga-vkvideo-d/back.lease',
        '/run/maga-vkvideo-d/back.lease.tmp',
        '/run/maga-vkvideo-d/back.sock',
        '/run/maga-vkvideo-back.env',
        '/run/maga-vkvideo-back.env.tmp',
        '/var/opt/maga-vkvideo-d/state/back-button.json',
        '/var/opt/maga-vkvideo-d/state/back-button.json.tmp'
    ];
    files.forEach(file => {
        try { fs.unlinkSync(at(file)); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
    });
    const result = { status: 'VK Ride physical BACK interception removed' };
    if (loaded(at('/proc')))
        result.reboot = 'Legacy VK Ride BACK processes fully unload at the next natural MGU start';
    return result;
}

module.exports = { cleanup: cleanup };
if (require.main === module) {
    try {
        // Only the Store's isolated test harness redirects these paths.
        const base = process.env.MGU_DEPLOY_FAKE_ROOT === '1' ? process.env.MGU_DEPLOY_ROOTFS : '';
        console.log(JSON.stringify(cleanup({base: base})));
    } catch (error) {
        console.error('BACK removal: ' + error.message);
        process.exitCode = 1;
    }
}
