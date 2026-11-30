'use strict';

// Exercise the production replay, stop and first-tick handlers with a pending native open.
const fs = require('fs');
const os = require('os');
const path = require('path');
const source = path.resolve(process.argv[2] || path.join(__dirname, '../..'));
const { create } = require(path.join(source, 'service', 'daemon'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vidrive-stop-waiter-'));

async function probe() {
    const d = create({root: tmp, wireguardInstalled: false, backend: async () => [],
        player: {noSetuid: true, fetchRetryMs: [], log: () => {}}});
    d.opts.retireNativeAudio = true;
    d.audio.grant = d.opts.nativeGrant = {};
    d.cur = {id: 'TEST0000001', gen: d.gen, dir: tmp};
    d.state = 'playing';
    d.ticking = true;
    d.toYtdec = d.savePos = d.prune = d.emit = () => {};
    d.audio.release = async () => {};
    d.backgroundButtons.holdCurrent = async () => ({grant: d.audio.grant});
    let didBegin, finishOld;
    const began = new Promise(resolve => { didBegin = resolve; });
    d.backgroundButtons.open = async () => {
        didBegin();
        await new Promise(resolve => { finishOld = resolve; });
    };
    const old = d.replayAt('resume');
    await began;
    if (!d.tickWaiter) throw Error('fixture did not reach pending replay');
    await d.stop('idle');
    const staleWaiterAfterStop = typeof d.tickWaiter === 'function';
    // A new file has opened and emitted exactly one good tick before the old client reply.
    d.cur = {id: 'TEST0000002', gen: d.gen, dir: tmp};
    d.state = 'playing';
    d.ticking = true;
    d.restart = {ms: 1200000};
    let seekFromFirstTick = null;
    d.seek = async ms => { seekFromFirstTick = ms; };
    d.onTime({elapsed: 100, total: 14400000});
    finishOld();
    await old;
    console.log(JSON.stringify({staleWaiterAfterStop, seekFromFirstTick}));
    if (staleWaiterAfterStop || seekFromFirstTick !== 1200000) process.exitCode = 1;
}

probe().catch(e => { console.error(e); process.exitCode = 2; })
    .then(() => require('child_process').execFileSync('python3', ['-c', 'import shutil,sys;shutil.rmtree(sys.argv[1])', tmp]));
