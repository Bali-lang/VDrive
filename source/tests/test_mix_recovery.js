'use strict';
// Run the shipped controller and daemon. Substitute only socket I/O, VK and playback hardware.
const assert = require('assert'), fs = require('fs'), path = require('path'), os = require('os');
const EventEmitter = require('events'), ui = require('./test_ui'), create = require('../service/daemon').create;
const roots = [];
const tick = () => new Promise(resolve => setImmediate(resolve));
function clean(dir) {
    fs.readdirSync(dir).forEach(name => {
        const file = path.join(dir, name);
        if (fs.lstatSync(file).isDirectory()) clean(file); else fs.unlinkSync(file);
    });
    fs.rmdirSync(dir);
}
process.on('exit', () => roots.forEach(clean));
function page(numbers, next) {
    return {items:numbers.map(n => ({vk_id:'-123_' + n, title:'Track ' + n})), next};
}
function fixture(backend) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-mix-recovery-')); roots.push(root);
    const h = ui.harness(), calls = [], events = [];
    const d = create({root, wireguardInstalled:false, player:{noSetuid:true, log:()=>{}},
        backend:async (method, args) => { calls.push(args.cursor); return backend(args.cursor); }});
    const f = {d, h, calls, events, plays:0, loseAppend:false};
    d.play = async (id, rect, fill, at, quality, skip, restore, items, index) => {
        f.plays++; d.cur = {id}; d.queue = items.slice(); d.queueIndex = index;
    };
    d.emit = e => { events.push(e); if (!(f.loseAppend && e.ev === 'mix_append')) h.emit(e); };
    d.setVideo = () => {};
    f.client = () => {
        const socket = new EventEmitter();
        socket.setEncoding = socket.write = () => {};
        socket.destroy = () => socket.emit('close');
        d.onClient(socket);
    };
    f.client();
    f.send = m => d.onLine(JSON.stringify(m));
    f.start = async () => {
        h.actions.category('music'); h.tick(); h.press('music:mix');
        await f.send(h.last('feed')); f.send(h.last('play')); return f;
    };
    f.playing = i => { d.queueIndex = i; d.cur.id = d.queue[i]; d.setState('playing'); };
    f.reconnect = () => {
        d.client.destroy(); h.emit({ev:'disconnected'}); f.client(); h.emit({ev:'connected'}); f.send(h.last('hello'));
    };
    return f;
}
async function reconnect() {
    let old, next, pending = 0;
    const f = await fixture(cursor => {
        if (!cursor) return page([1,1,2,3,4,5], 'one');
        if (cursor === 'one') return page([5,6,7,8,9], 'two');
        if (++pending === 1) return new Promise(resolve => { old = resolve; });
        return new Promise(resolve => { next = resolve; });
    }).start();
    assert.strictEqual(f.h.last('play').items.length, 5);
    f.loseAppend = true; f.playing(2); await tick();
    assert.strictEqual(f.d.queue.length, 9); assert.strictEqual(f.h.state.items.length, 5);
    f.playing(6); f.loseAppend = false;
    f.reconnect();
    assert.strictEqual(f.plays, 1);
    assert.deepStrictEqual(Array.from(f.h.state.items, item => item.id), f.d.queue);
    assert.strictEqual(f.events.filter(e => e.ev === 'mix_sync').pop().index, 6);
    old(page([90], null)); await tick(); assert.strictEqual(f.d.queue.length, 9);
    next(page([10], null)); await tick(); assert.strictEqual(f.d.queue.length, 10);
    f.h.back();
    assert.deepStrictEqual(Array.from(f.h.state.items, item => item.id), f.d.queue);
    assert.strictEqual(f.h.state.error, '');
    // A client without the active ticket cannot adopt the running mix.
    f.client(); f.send({cmd:'hello', mixTicket:'wrong'});
    assert.strictEqual(f.events.filter(e => e.ev === 'mix_sync').pop().active, false);
    const ticket = f.h.last('play').mixTicket;
    f.send({cmd:'play', id:f.d.queue[0], items:f.d.queue.slice(), index:0});
    f.send({cmd:'hello', mixTicket:ticket});
    assert.strictEqual(f.events.filter(e => e.ev === 'mix_sync').pop().active, false);
    console.log('PASS reconnect: initial dedupe, missed append restored, stale reply discarded, manual queue, ticket isolation, no replay');
}
async function trimmedQueue() {
    let n = 0;
    const f = await fixture(() => page(Array.from({length:20}, () => ++n), String(n))).start();
    f.loseAppend = true;
    for (let i = 0; i < 12; i++) { f.playing(f.d.queue.length - 1); await tick(); }
    assert.strictEqual(f.d.queue.length, 250);
    assert.strictEqual(f.d.queueIndex, 229);
    assert.strictEqual(f.d.queue[f.d.queueIndex], f.d.cur.id);
    f.reconnect();
    assert.strictEqual(f.plays, 1);
    const sync = f.events.filter(e => e.ev === 'mix_sync').pop();
    assert.strictEqual(sync.index, 229);
    assert.strictEqual(f.h.state.items[sync.index].id, f.d.cur.id);
    f.h.back();
    assert.deepStrictEqual(Array.from(f.h.state.items, item => item.id), f.d.queue);
    assert.strictEqual(f.h.state.selectedId, f.d.cur.id);
    console.log('PASS reconnect after trimming: bounded 250-item queue, correct current index and restored browsing snapshot');
}
async function duplicatePages() {
    const f = await fixture(c => !c ? page([1,2], 'a') : c === 'a' ? page([2,1], 'b') : page([2,3], null)).start();
    f.playing(1); await tick(); assert.strictEqual(f.d.queue.length, 3);
    f.playing(2); await tick(); assert.deepStrictEqual(f.calls, [undefined,'a','b']);
    for (const cycle of [true,false]) {
        const bounded = await fixture(c => !c ? page([1], 'a') :
            page([], cycle ? (c === 'a' ? 'b' : 'a') : c + 'a')).start();
        bounded.playing(0); await tick(); bounded.playing(0); await tick();
        assert.strictEqual(bounded.calls.length, cycle ? 3 : 5);
    }
    // Advance just the delay between overlap-only bursts, leaving the daemon and controller intact.
    const realNow = Date.now, realTimeout = global.setTimeout;
    let now = Date.now(), delayed;
    try {
        Date.now = () => now;
        global.setTimeout = (callback, ms) => {
            if (ms !== 30000) return realTimeout(callback, ms);
            delayed = callback;
            return {unref() {}};
        };
        const fifth = await fixture(c => !c ? page([1], 'a') :
            c === 'aaaaa' ? page([2], null) : page([1], c + 'a')).start();
        fifth.playing(0); await tick();
        assert.strictEqual(fifth.calls.length, 5);
        fifth.playing(0); await tick(); assert.strictEqual(fifth.calls.length, 5);
        assert(delayed);
        now += 30000; delayed(); await tick();
        assert.strictEqual(fifth.calls.length, 6);
        assert.strictEqual(fifth.d.queue.length, 2);
        const cancelled = await fixture(c => !c ? page([1], 'a') : page([1], c + 'a')).start();
        cancelled.playing(0); await tick();
        cancelled.send({cmd:'play', id:cancelled.d.queue[0], items:cancelled.d.queue.slice(), index:0});
        now += 30000; delayed(); await tick(); assert.strictEqual(cancelled.calls.length, 5);
    } finally { Date.now = realNow; global.setTimeout = realTimeout; }
    const transient = await fixture(c => { if (c) throw new Error('429'); return page([1], 'a'); }).start();
    transient.playing(0); await tick(); transient.playing(0); await tick();
    transient.reconnect(); await tick(); assert.strictEqual(transient.calls.length, 2);
    transient.send({cmd:'network', mode:'direct'});
    transient.send({cmd:'hello', mixTicket:transient.h.last('play').mixTicket});
    assert.strictEqual(transient.events.filter(e => e.ev === 'mix_sync').pop().active, false);
    console.log('PASS duplicate-only continuation, overlap, EOF, cursor cycle and bounded delayed fifth page and cancellation, 429 cooldown, generation isolation');
}
async function terminalPage() {
    for (const action of ['advance','pause','seek','stop','source','client','network','timeout','client-after-page']) {
        let reply, rejectPage, releaseAudio;
        const f = await fixture(cursor => cursor ? new Promise((resolve,reject) => {
            reply = resolve; rejectPage = reject;
        }) : page([1],'next')).start();
        const d = f.d, clip = d.cur, buttons = d.backgroundButtons;
        Object.assign(clip,{gen:d.gen,rect:'1280x424',endClock:{source:buttons.revision}});
        Object.assign(d,{elapsed:600000,total:600000,sawPlay:true,ticking:true});
        buttons.selected = async () => ({id:'VDrive',revision:buttons.revision});
        d.audio.vodEnded = async () => true;
        if (action === 'client-after-page') d.audio.release = () => new Promise(resolve => { releaseAudio = resolve; });
        f.playing(0);
        const ended = d.finishVod();
        await tick();
        assert(clip.stopped && clip.queueEnd && reply,'EOF waits for the in-flight page');
        assert.deepStrictEqual(f.calls,[undefined,'next']);
        if (action === 'pause' || action === 'seek' || action === 'stop')
            await f.send({cmd:action,id:clip.id,ms:35000});
        if (action === 'source') buttons.changed();
        if (action === 'client') f.client();
        if (action === 'network') f.send({cmd:'network',mode:'direct'});
        if (action === 'timeout') rejectPage(new Error('VK timeout'));
        else reply(page([1,2],null));
        if (action === 'client-after-page') {
            await tick(); assert.strictEqual(d.queue.length,2);
            f.client(); releaseAudio();
        }
        await ended;
        assert.strictEqual(d.state,action === 'stop' ? 'idle' : 'ended',action);
        const appended = f.events.filter(e => e.ev === 'mix_append');
        if (action === 'advance') {
            assert.strictEqual(appended.length,1);
            const next = appended[0].items[0].id, token = d.endedNext.token;
            assert.strictEqual(d.endedNext.next,next);
            await f.send({cmd:'advanceEnded',endToken:token});
            await f.send({cmd:'advanceEnded',endToken:token});
            assert.strictEqual(f.plays,2); assert.strictEqual(d.cur.id,next);
        } else {
            assert.strictEqual(appended.length,action === 'client-after-page' ? 1 : 0,action);
            assert(!d.endedNext,action); assert.strictEqual(f.plays,1,action);
        }
    }
    console.log('PASS terminal mix page: one next, pause, seek, stop, source, client, network, timeout and client change after append');
}
async function delayedSeekTick() {
    const f = await fixture(() => page([1,2],null)).start();
    const d = f.d, clip = d.cur;
    Object.assign(clip,{gen:d.gen,rect:'1280x424'});
    Object.assign(d,{sawPlay:true,ticking:true});
    d.backgroundButtons.selected = async () => ({id:'VDrive',revision:d.backgroundButtons.revision});
    let finishRead, seekTarget;
    d.audio.vodEnded = () => new Promise(resolve => { finishRead = resolve; });
    d.audio.mp = {callMethod:async (method,args) => {
        assert.strictEqual(method,'setTime'); seekTarget = args.newTimeElapsed;
    }};
    d.audio.release = async () => {};
    f.playing(0); d.onTime({elapsed:599800,total:600000});
    const end = d.finishVod();
    await tick(); assert(finishRead);
    await f.send({cmd:'seek',id:clip.id,ms:35000});
    assert.strictEqual(seekTarget,35000);
    // The old terminal GET and its last time notification were already in flight.
    d.onTime({elapsed:599999,total:600000}); finishRead(true); await end;
    assert(!d.endedNext); assert.strictEqual(d.cur,clip); assert.strictEqual(d.state,'playing');
    console.log('PASS cached VOD seek cancels an earlier EOF read even when a late terminal tick follows setTime');
}
async function thumbs() {
    const f = fixture(() => page([], null)), id = ui.item(1).id;
    const folder = path.join(f.d.opts.cacheDir, 'thumbs');
    fs.mkdirSync(f.d.opts.cacheDir); fs.mkdirSync(folder);
    for (const width of [160,320]) {
        const height = width * 9 / 16, bytes = width * height * 4;
        fs.writeFileSync(path.join(folder, id + '.rgba'), Buffer.alloc(bytes)); await f.d.thumb(id);
        assert.deepStrictEqual(f.h.lastImage, {pid:f.h.state.thumbs[id].pid,width,height,bytes});
    }
    const last = f.h.lastImage;
    for (const wh of [[160,180],[320,90]]) {
        f.h.emit({ev:'thumb',id,w:wh[0],h:wh[1],rgba:Buffer.alloc(wh[0] * wh[1] * 4).toString('base64')});
    }
    f.h.emit({ev:'thumb',id,w:160,h:90,rgba:'AAAA'});
    assert.strictEqual(f.h.lastImage, last);
    console.log('PASS real cached textures 160x90 and 320x180, invalid dimensions and byte count');
}
(async () => { await reconnect(); await trimmedQueue(); await duplicatePages(); await terminalPage(); await delayedSeekTick(); await thumbs(); })().catch(error => {
    console.error(error); process.exitCode = 1;
});
