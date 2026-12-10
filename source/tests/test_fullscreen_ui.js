'use strict';
// Actual controller + Recorder targets + actual strict speed guard, without a car or GPU.
const assert = require('assert');
const ui = require('./test_ui');

function fullTargets(h) {
    ui.safeTargets(h);
    const targets = h.targets();
    assert.deepStrictEqual(targets.map(t => t.key), ['player:fullscreen','player:rw','player:toggle','player:ff','player:zoom','player:stop','player:comments']);
    assert(targets.some(t => t.key === h.state.focus), 'iDrive focus stays reachable');
    targets.forEach((t, i) => targets.slice(i + 1).forEach(u => {
        assert(t.x + t.w <= u.x || u.x + u.w <= t.x || t.y + t.h <= u.y || u.y + u.h <= t.y,
            'No covered touch/controller target: ' + t.key + ', ' + u.key);
    }));
    assert.deepStrictEqual(h.cv.videoFrames, [[1, 0, 0, 1600, 530, 0]], 'fullscreen video spans the entire display; controls keep their inset');
}
function playing() {
    const h = ui.harness({ realParked: true }), item = ui.item(90);
    h.emit({ ev: 'feed', which: 'home', items: [item] });
    h.press('video:' + item.id);
    h.emit({ ev: 'state', state: 'playing', id: item.id, title: item.title });
    h.emit({ ev: 'time', elapsed: 20000, total: 600000 });
    return h;
}
function enter(h) {
    h.press('player:fullscreen'); assert.strictEqual(h.state.fullscreen, true); fullTargets(h);
}
function normal(h) {
    assert.strictEqual(h.state.fullscreen, false); assert.strictEqual(h.state.mode, 'player'); ui.safeTargets(h);
    assert(h.targets().some(t => t.key === 'player:fullscreen'));
    assert(h.targets().some(t => t.key === 'player:stop'));
    assert(h.targets().some(t => t.key === h.state.focus), 'focus returns to normal player');
}
function noPicture(h, before) {
    assert.strictEqual(h.last('video').on, false);
    assert.strictEqual(h.state.videoVisible, false);
    assert.strictEqual(h.state.fullscreen, false);
    assert(h.drops.length > before, 'GPU layer dropped');
    assert.strictEqual(h.cv.videoFrames.length, 0);
}

(async () => {
    const h = playing();
    assert.strictEqual(h.state.moving, true, 'unknown speed is guarded by real Parked.watch');
    assert(!h.targets().some(t => t.key === 'player:fullscreen'));
    h.actions.fullscreen(); h.tick(); assert(!h.state.fullscreen);
    h.speed(65535); assert(!h.state.videoVisible, 'invalid initial speed does not authorize video');
    h.speed(0);
    assert.deepStrictEqual(h.cv.videoFrames, [[1, 120, 113, 830, 325, 18]]);
    h.land('player:fullscreen');
    const commands = h.commands.length;
    enter(h);
    assert(!h.commands.slice(commands).some(c => ['play', 'quality'].indexOf(c.cmd) >= 0),
        'fullscreen updates the decoder viewport without refetching or changing stream quality');
    assert(h.commands.slice(commands).some(c=>c.cmd==='fill'&&c.on===false&&c.rect==='1280x424'));
    h.press('player:rw'); assert.strictEqual(h.last('seek').ms, 10000);
    h.press('player:ff'); assert.strictEqual(h.last('seek').ms, 20000);
    h.press('player:toggle'); assert(h.last('pause'));
    h.emit({ ev: 'state', state: 'paused' }); fullTargets(h);
    h.press('player:toggle'); assert(h.last('resume'));
    h.emit({ ev: 'state', state: 'playing', buffering: true }); fullTargets(h);
    h.emit({ ev: 'state', state: 'playing', buffering: false });
    h.press('player:fullscreen'); normal(h);
    const stops = h.commandsOf('stop').length, pauses = h.commandsOf('pause').length;
    enter(h); assert(h.back()); normal(h);
    assert.strictEqual(h.commandsOf('stop').length, stops, 'Back exits fullscreen while audio continues');
    assert(h.back()); assert.strictEqual(h.state.mode, 'home');
    h.press('mini:open'); normal(h);

    enter(h); let dropped = h.drops.length;
    h.visibility(false, true); noPicture(h, dropped);
    h.visibility(true, true); fullTargets(h);
    dropped = h.drops.length;
    h.visibility(true, false); noPicture(h, dropped);
    h.visibility(true, true); fullTargets(h);
    dropped = h.drops.length;
    let finishSpelling;
    h.spellPending = new Promise(resolve => { finishSpelling = resolve; });
    h.actions.search(); h.tick(); noPicture(h, dropped);
    finishSpelling(null); await ui.flush(h); h.spellPending = null; normal(h);
    assert.strictEqual(h.commandsOf('stop').length, stops);
    assert.strictEqual(h.commandsOf('pause').length, pauses, 'hidden app, popup and speller keep audio');

    ['BTN_PLAY', 'BTN_RW', 'BTN_FF', 'BTN_LIST'].forEach(id => {
        enter(h); h.button(id); normal(h);
    });
    enter(h); h.button('BTN_FIND'); await ui.flush(h); normal(h);
    const beforeMoving = { pause: h.commandsOf('pause').length, stop: h.commandsOf('stop').length };
    enter(h); dropped = h.drops.length; h.speed(640); noPicture(h, dropped);
    assert.strictEqual(h.state.moving, true); assert.strictEqual(h.state.mode, 'player');
    h.speed(0); normal(h);
    enter(h); dropped = h.drops.length; h.advance(5001); noPicture(h, dropped);
    assert.strictEqual(h.state.moving, true, 'stale speed closes fullscreen and drops video');
    assert.strictEqual(h.commandsOf('pause').length, beforeMoving.pause);
    assert.strictEqual(h.commandsOf('stop').length, beforeMoving.stop);
    h.speed(0); enter(h); h.press('player:stop');
    assert.strictEqual(h.state.fullscreen, false); assert.strictEqual(h.state.player.state, 'idle'); assert(h.last('stop'));
    const queue = playing(), first = queue.state.player.id, next = ui.item(92).id;
    queue.speed(0); enter(queue);
    const fullRect = queue.last('fill').rect;
    queue.emit({ev:'state',state:'preparing',id:next});
    assert.strictEqual(queue.last('fill').rect, fullRect);
    assert(!queue.targets().some(t=>t.key==='player:details' || t.key==='nav:home'),
        'preparing the next item keeps the full player layout');
    assert.deepStrictEqual(queue.cv.videoFrames,[],'old frames hidden before the new track plays');
    queue.emit({ev:'state',state:'playing',id:next});
    queue.emit({ev:'time',elapsed:5000,total:600000}); fullTargets(queue);
    queue.visibility(false,false);
    const hiddenFills=queue.commandsOf('fill').length;
    queue.emit({ev:'state',state:'preparing',id:first});
    queue.emit({ev:'state',state:'playing',id:first});
    queue.emit({ev:'time',elapsed:1000,total:600000});
    assert.strictEqual(queue.commandsOf('fill').length,hiddenFills,'background switch cannot downgrade the viewport');
    assert.deepStrictEqual(queue.cv.videoFrames,[]);
    queue.visibility(true,true);fullTargets(queue);assert.strictEqual(queue.last('fill').rect,fullRect);
    queue.emit({ev:'state',state:'ended',id:first,endToken:'eof-one'});
    assert.strictEqual(queue.last('advanceEnded').endToken,'eof-one');
    queue.emit({ev:'state',state:'preparing',id:next});queue.emit({ev:'state',state:'playing',id:next});
    queue.emit({ev:'time',elapsed:6000,total:600000});fullTargets(queue);
    queue.press('player:fullscreen');normal(queue);
    queue.emit({ev:'state',state:'preparing',id:first});queue.emit({ev:'state',state:'playing',id:first});
    normal(queue);assert.deepStrictEqual(queue.cv.videoFrames,[[1,120,113,830,325,18]]);
    queue.emit({ev:'time',elapsed:500,total:600000});
    enter(queue);queue.emit({ev:'state',state:'ended',id:first});
    assert(!queue.state.fullscreen,'end of queue clears the choice');

    const native = ui.harness({place:{full:true,w:1920,h:720,scale:1.2,ox:24,oy:12}});
    const row = ui.item(91);
    native.emit({ev:'feed',which:'home',items:[row]});native.press('video:'+row.id);
    native.emit({ev:'state',state:'playing',id:row.id});native.press('player:fullscreen');
    assert.deepStrictEqual(native.cv.videoFrames,[[1,0,0,1600,600,0]],'use the full native width and all 720 physical pixels of renderer height');
    assert.strictEqual(native.cv.chrome,null,'kit chrome must not cover the fullscreen scene');
    native.targets().forEach(t=>{
        const x=t.x*1.2+24,y=t.y*1.2+12;
        assert(x>=110*1.2 && x+t.w*1.2<=1920 && y>=0 && y+t.h*1.2<=720,'physical targets match drawing and remain reachable');
    });
    native.press('player:rw');assert.strictEqual(native.last('seek').ms,0);
    assert(native.back());assert(!native.state.fullscreen);
    console.log('PASS: fullscreen geometry, distinct reachable touch/iDrive targets, Back/button/hidden-control exit, pause/seek/stop, real unknown/moving/stale speed guard, hide/popup/speller drop video and preserve audio (no car hardware)');
})().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
