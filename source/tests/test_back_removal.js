'use strict';
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const ui = require('./test_ui'), cleanup = require('../backgate/cleanup').cleanup;
const create = require('../service/daemon').create;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-back-removal-'));
function write(relative, text) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), {recursive:true}); fs.writeFileSync(file, text); return file;
}
(async () => {
    const h = ui.harness({backGate:true}), row = ui.item(1);
    h.emit({ev:'feed',which:'home',items:[row]}); h.press('video:' + row.id);
    h.emit({ev:'state',state:'playing',id:row.id}); h.press('player:fullscreen');
    for (const ev of ['back_status','back_session','hardware_back','back_configured'])
        h.emit({ev:ev,loaded:true,supported:true,configured:true,session:1,at:h.now});
    h.advance(100); h.emit({ev:'hardware_back',session:1,at:h.now});
    assert(h.state.fullscreen && !h.closed && !h.last('stop'), 'retired events cannot navigate, close, or stop playback');
    assert(h.back()); assert(!h.state.fullscreen, 'normal left-tilt navigation is retained');
    h.press('player:back'); assert.strictEqual(h.state.mode, 'home');
    h.press('nav:settings');
    assert(!h.targets().some(t => /^back:/.test(t.key)), 'there is no physical BACK assignment control');
    h.visibility(false, false); h.visibility(true, true); h.advance(10000);
    assert(!h.commands.some(c => /^back_/.test(c.cmd)), 'UI cannot arm or learn physical BACK');

    const lease = write('run/maga-vkvideo-d/back.lease', 'old selector');
    const assignment = write('var/opt/maga-vkvideo-d/state/back-button.json', '{"offset":6}');
    for (const f of ['run/maga-vkvideo-d/back.lease.tmp','run/maga-vkvideo-d/back.sock',
        'run/maga-vkvideo-back.env','run/maga-vkvideo-back.env.tmp',
        'var/opt/maga-vkvideo-d/state/back-button.json.tmp']) write(f, 'retired');
    const other = write('etc/systemd/system/hmi.service.d/zz-mgu-inputgate.conf', 'foreign preload');
    const env = write('run/inputgate.env', 'LD_PRELOAD="/lib/other.so /var/opt/mgu-inputgate/current/inputgate.so"\n');
    const account = write('var/opt/maga-vkvideo-d/state/vk-account.json', 'fixture account remains');
    const settings = write('var/opt/maga-vkvideo-d/conf/settings.json', 'fixture settings remain');
    const strikes = write('var/opt/maga-vkvideo-back/boot/strikes', '2');
    write('proc/123/comm', 'HmiMain3D\n');
    write('proc/123/maps', 'mapped /var/opt/maga-vkvideo-back/versions/0.3.6/vkride-back.so\n');
    const first = cleanup({base:root});
    assert(first.reboot, 'a mapped library is reported for the next natural start');
    assert(!fs.existsSync(lease) && !fs.existsSync(assignment));
    assert(!fs.existsSync(path.join(root,'run/maga-vkvideo-d/back.sock')));
    assert(!fs.existsSync(path.join(root,'run/maga-vkvideo-back.env')));
    assert.strictEqual(fs.readFileSync(other,'utf8'),'foreign preload');
    assert(fs.readFileSync(env,'utf8').includes('inputgate.so'));
    assert.strictEqual(fs.readFileSync(account,'utf8'),'fixture account remains');
    assert.strictEqual(fs.readFileSync(settings,'utf8'),'fixture settings remain');
    assert.strictEqual(fs.readFileSync(strikes,'utf8'),'2', 'rollback boot history is preserved');
    assert(cleanup({base:root}).reboot, 'cleanup can be repeated with a mapped old library');
    fs.unlinkSync(path.join(root,'proc/123/maps'));
    assert(!cleanup({base:root}).reboot);
    write('proc/124/comm','node\n');
    write('proc/124/cmdline','/usr/bin/node\0/var/opt/maga-vkvideo-back/current/guard.js\0check\0');
    assert(cleanup({base:root}).reboot, 'a deferred old checker is also reported');
    const stale = write('etc/systemd/system/hmi.service.d/zzzz-vkvideo-back.conf', 'old hook');
    assert.throws(() => cleanup({base:root}), /Store has not removed/, 'an incomplete persistent removal must be visible');
    fs.unlinkSync(stale);

    const d = create({root:path.join(root,'daemon'),wireguardInstalled:false,backend:async()=>[],
        player:{noSetuid:true,sock:path.join(root,'ctl.sock'),log:()=>{}}});
    const events = []; d.emit = event => events.push(event);
    d.audio.release = async () => {}; d.rc.off = async () => {}; d.rc.close = async () => {};
    const usedAt = d.usedAt;
    for (let i=0;i<5;i++) for (const cmd of ['back_arm','back_learn','back_status','back_cancel'])
        await d.onLine(JSON.stringify({cmd:cmd,on:true}));
    assert.strictEqual(d.backKeys, undefined);
    assert.strictEqual(events.length,0, 'old UI heartbeats are ignored without unrelated errors');
    assert.strictEqual(d.usedAt,usedAt, 'retired heartbeats cannot keep the player active');
    assert(!fs.existsSync(path.join(root,'back.lease')) && !fs.existsSync(path.join(root,'back.sock')));
    await d.close();
    console.log('PASS: physical BACK UI/commands retired; ordinary navigation retained; repeated migration preserves other preload, credentials and rollback guard; loaded legacy processes are deferred');
})().catch(error => { console.error(error.stack || error); process.exitCode=1; })
    .then(() => fs.rmSync(root,{recursive:true,force:true}));
