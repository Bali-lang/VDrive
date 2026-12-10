'use strict';

const assert = require('assert');
const { Recorder, setImage } = require('../kit/runtime/record');
const { Display } = require('../kit/runtime/display');
const { RenderClient } = require('../kit/runtime/renderd');

const id = 8, color = Buffer.from([25, 180, 90, 255]);
setImage(id, 1, 1, color);
const quiet = { info: () => {}, warn: () => {} };
const gpu = new RenderClient('artwork-replay', quiet, { native: true });
const packets = [];
gpu._write = packet => { packets.push(packet); return true; };
gpu.placement = { x: 0, y: 0, w: 16, h: 16, scale: 1 };

const display = Object.create(Display.prototype);
Object.assign(display, {
    gpu, log: quiet, screen: { name: 'VIEW' }, ui: { isVisible: () => true },
    active: () => gpu.ready, ownable: () => false, tickHandlers: [],
    _hmiBar: () => {}, _layoutChanged: () => {}, _stats: () => {}
});
let keepAlive, replay;
const originalInterval = global.setInterval;
function draw(native, withCover) {
    const frame = new Recorder(16, 16);
    frame.clear('#101010');
    if (withCover) {
        if (native) frame.picture(id, 3, 5, 6, 6, 1);
        else frame.image(id, 3, 5, 6, 6);
    }
    display._send('VIEW_GFX', frame, (name, canvas) => { replay = canvas; }, false);
}
function pixel(x, y) {
    const at = (y * 16 + x) * 4;
    return Array.from(replay.d.slice(at, at + 4));
}
function expectArtwork(reason) {
    assert(replay, reason + ' did not submit the HMI canvas');
    assert.deepStrictEqual(pixel(6, 8), Array.from(color), reason + ' lost cover pixels');
    assert.deepStrictEqual(pixel(2, 8), [16, 16, 16, 255], reason + ' misplaced the cover');
    replay = null;
}
try {
    // Capture the real keepalive callback and drive it without wall-clock races.
    global.setInterval = fn => { keepAlive = fn; return { unref: () => {} }; };
    for (const native of [true, false, true]) {
        gpu._reset();
        gpu.ready = true;
        gpu.native = native;
        display.shownT = Date.now() - 3000;
        display.softDone = false;
        if (display.last) {
            packets.length = 0;
            display.lastSent = 0;
            keepAlive();
            assert.strictEqual(packets.length, 0, 'old dialect frame sent after reconnect');
            replay = null;
        }
        draw(native, false);
        display.softDone = false;
        display._softIfNoTick();
        assert.deepStrictEqual(pixel(6, 8), [16, 16, 16, 255], 'first fallback shows the placeholder');
        replay = null;
        packets.length = 0;
        draw(native, true);
        assert(packets.some(packet => packet.readUInt32LE(0) === (native ? 10 : 9) &&
            packet.readUInt32LE(8) === id && packet.slice(20).equals(color)), 'cover re-upload missing');
        display._softIfNoTick();
        expectArtwork('delayed cover while GPU has sent no tick');
        display._softIfNoTick();
        assert.strictEqual(replay, null, 'unchanged artwork should not repaint the fallback');
        display.tickT = Date.now();
        setImage(id, 1, 1, color);
        draw(native, true);
        display._softIfNoTick();
        assert.strictEqual(replay, null, 'real GPU ticks suppress the startup fallback');
        display.tickT = 0;
        // RenderClient clears native before it emits close. Replay must remember
        // the saved frame's actual op 18 layout through that transition.
        gpu.ready = gpu.native = false;
        display._lost();
        expectArtwork('disconnected GPU');
    }
    console.log('PASS: native/upstream saved covers replay on both HMI fallbacks and reconnect');
} finally {
    global.setInterval = originalInterval;
    gpu.close();
}
