'use strict';
// Exercise the actual application controller and actual Recorder targets, with no car or network.
const assert = require('assert'), fs = require('fs'), path = require('path'), vm = require('vm');
const View = require('../apps/maga_vkvideo/view');
const Recorder = require('../kit/runtime/record').Recorder;
const source = fs.readFileSync(path.join(__dirname, '../apps/maga_vkvideo/main.js'), 'utf8');
function item(n, extra) {
    return Object.assign({ id: 'ui000000' + String(n).padStart(3, '0'), title: 'Видео ' + n,
        channel: 'Канал VK', owner_id: -42, duration_s: 600 }, extra || {});
}
function harness(options) {
    options = options || {};
    const h = { commands: [], focusCalls: [], backgrounds: [], drops: [], videos: [], moving: false,
        visible: true, foreground: true, now: 100000, spellCalls: 0, spellValue: null, timers: new Map() };
    const values = options.settingsStore ? options.settingsStore.values : options.settings || {quality:'480'}, settingListeners = [];
    h.savedSettings = values;
    let start, event, render, cv, actions, state, focusHandler, visibleHandler, popupHandler, backHandler, swipeHandler, touchHandler, tapHandler, timerId = 0;
    class Connection {
        constructor(log, handler) { event = handler; }
        connect() { event({ ev: 'connected' }); }
        send(message) { h.commands.push(JSON.parse(JSON.stringify(message))); return true; }
    }
    const deps = {
        fs: { statSync() { return { isFile: () => true, ino: 123 }; } },
        './kit/mgu': { run(spec) { start = spec.start; } },
        './kit/parked': { watch(ctx, log, opts) {
            assert.strictEqual(opts.strict, true);
            return options.realParked ? require('../kit/runtime/parked').watch(ctx, log, Object.assign({}, opts, { now: () => h.now })) :
                { moving: () => h.moving };
        } },
        './kit/record': { setImage(pid, width, height, data) { h.lastImage = {pid, width, height, bytes:data.length}; } },
        './connection': { Connection },
        './selected-source': require('../apps/maga_vkvideo/selected-source'),
        './skip-input': require('../apps/maga_vkvideo/skip-input'),
        './volume': require('../apps/maga_vkvideo/volume'),
        './comments': require('../apps/maga_vkvideo/comments'),
        './speller': { spell() { h.spellCalls++; return h.spellPending || Promise.resolve(h.spellValue); } },
        './view': { CATEGORIES:View.CATEGORIES, clock: View.clock, decoderRect:View.decoderRect, seekBar:View.seekBar, canSeek:View.canSeek, draw(canvas, s, a) { state = s; actions = a; return View.draw(canvas, s, a); } }
    };
    const ctx = {
        spec: { version: '9.8.7-test' },
        ui: { close(name) {h.closed=(h.closed||0)+1;h.visible=false;return Promise.resolve();},onClick(id, fn) { h.buttons = h.buttons || {}; h.buttons[id] = fn; }, onVisible(fn) { visibleHandler = fn; }, onFocus(fn) { popupHandler = fn; },
            isVisible: () => h.visible, hasFocus: () => h.foreground, open() { h.openCalls=(h.openCalls||0)+1; }, image() {} },
        settings: options.settingsStore || { get: key => values[key], set(k, v) { h.setting = [k, v]; values[k]=v; settingListeners.forEach(fn=>fn(k,v)); }, onChange(fn){settingListeners.push(fn);} }, log: options.log || { info() {}, warn() {}, error() {} },
        signals: Object.assign({ watch(service, instance, handlers, log, opts) {
            assert.strictEqual(opts.pollMs, 2000); h.speedHandler = handlers.statusCarSpeed2; return Promise.resolve({});
        } },options.signals||{}),
        background(k, on) { h.backgrounds.push(on); }, hideButton() {},
        onPageFocus(fn) { focusHandler = fn; }, onBack(fn) { backHandler = fn; }, onSwipe(fn) { swipeHandler = fn; }, onLayout() {},
        onTouch(fn) { touchHandler = fn; }, onTap(fn) { tapHandler = fn; },
        focus(key) { h.focusCalls.push(key); if (h.controller) h.controller.focusPage(key); else if (focusHandler) focusHandler(key); },
        canvas() {
            cv = new Recorder(1600, 530); cv.own = true; cv.place = options.place || true; cv.videoFrames = [];
            cv.chrome = {tabs:null};
            cv.textCalls = [];
            const text = cv.text;
            cv.text = function (value) { this.textCalls.push(String(value)); return text.apply(this, arguments); };
            const video = cv.video;
            cv.video = function () { this.videoFrames.push(Array.prototype.slice.call(arguments)); return video.apply(this, arguments); };
            return cv;
        },
        loop(name, fps, fn) { render = fn; },
        display: { place:options.place || null,gpu: { native: true,onScreen:!!options.backGate,inFront:!!options.backGate, video(id, file) { h.videos.push(file); }, dropVideo(id) { h.drops.push(id); } } }
    };
    vm.runInNewContext(source, { require(name) { assert(name in deps, name); return deps[name]; }, Buffer,
        Date: { now: () => h.now }, setTimeout(fn, ms) { const id = ++timerId; h.timers.set(id, { fn, at: h.now + ms }); return id; },
        clearTimeout(id) { h.timers.delete(id); }, console });
    if(options.hostMoves){
        const History=require('../kit/runtime/entry').HostHistory;
        let hostBack;
        h.history=new History(38,(from,to)=>{options.hostMoves.push([from,to]);h.history.shown(to);},()=>hostBack());
        h.history.shown(0);
        ctx.onHostBack=fn=>{hostBack=fn;};
        ctx.navigationDepth=n=>h.history.sync(n);
    }
    start(ctx);
    h.tick = () => { render(); h.state = state; h.actions = actions; h.cv = cv;
        if (h.controller) h.controller.pageTargets = cv.targets; return state; };
    h.emit = message => { event(message); h.tick(); };
    h.targets = () => { h.tick(); return cv.targets; };
    h.press = key => {
        h.tick(); const t = cv.targets.filter(t => t.key === key)[0];
        assert(t, 'Missing reachable target: ' + key + ' in ' + state.mode + '; have ' + cv.targets.map(t => t.key).join(', '));
        if (focusHandler) focusHandler(key); t.run(); h.tick();
    };
    h.land = (key, how) => { focusHandler(key, how); h.tick(); };
    h.speed = raw => { h.speedHandler({ speedVehicleCentreOfGravity: raw }); h.tick(); };
    h.button = id => { h.buttons[id](); h.tick(); };
    h.back = () => { const result = backHandler(); h.tick(); return result; };
    h.swipe = delta => { const result = swipeHandler(delta); h.tick(); return result; };
    h.visibility = (visible, foreground) => { h.visible = visible; h.foreground = foreground; visibleHandler(); popupHandler(); h.tick(); };
    h.advance = ms => {
        h.now += ms;
        Array.from(h.timers).forEach(pair => { if (pair[1].at <= h.now) { h.timers.delete(pair[0]); pair[1].fn(); } });
        h.tick();
    };
    h.commandsOf = name => h.commands.filter(c => c.cmd === name);
    h.last = name => h.commandsOf(name).slice(-1)[0];
    h.changeSetting = (key,value) => {ctx.settings.set(key,value);h.tick();};
    // Exercise the kit's actual rotary/touch dispatch, without opening a renderer.
    h.attachController = () => {
        const Display = require('../kit/runtime/display').Display;
        const d = Object.create(Display.prototype);
        Object.assign(d,{place:options.place || {scale:1,ox:0,oy:0,w:1600,h:530},pageTargets:cv.targets,tickHandlers:[],
            focusKey:'tgt:'+state.focus,tabs:[],sheet:null,log:ctx.log,onPageFocus:focusHandler,onBack:backHandler,
            onTouch:touchHandler,onTap:tapHandler,onSwipe:swipeHandler});
        d._tabList = () => ({tabs:[],sel:-1,settings:-1});d.fill=d.own=()=>true;d.buttons=()=>[];d.barH=()=>0;
        d._repaint = () => h.tick();h.controller=d;
        let counter=100;const signal=pb=>({frontRotaryEncoderOperation:counter,frontRotaryEncoderPushButton:pb,frontRotaryEncoderDeflection:0});
        d._ccu(signal(0));
        h.rotate = delta => {counter+=delta;d._ccu(signal(0));h.tick();};
        h.knobPress = () => {d._ccu(signal(1));h.tick();d._ccu(signal(0));h.tick();};
        h.touch = (phase,x,y) => {d._touch(phase,x,y);h.tick();};
        return d;
    };
    h.tick(); return h;
}
function safeTargets(h) {
    const keys = new Set();
    h.targets().forEach(t => {
        assert(!keys.has(t.key), 'Duplicate focus key: ' + t.key); keys.add(t.key);
        if (View.carousel(h.state) && (/^video:/.test(t.key) || t.key === 'feed:more') && (t.x+t.w<=0 || t.x>=1600)) {
            assert(t.y>=168 && t.y+t.h<=466,'offscreen rotary tile stays in the video row');return;
        }
        assert(t.x >= 110 && t.x + t.w <= 1580 && t.y >= 0 && t.y + t.h <= 530, 'Clipped target: ' + t.key);
        assert(t.w >= 44 && t.h >= 30, 'Tiny target: ' + t.key);
        assert.strictEqual(typeof t.run, 'function');
    });
}
async function flush(h) { await Promise.resolve(); await Promise.resolve(); h.tick(); }
module.exports = { harness, item, safeTargets, flush };
if (require.main === module)
(async () => {
    const moves=[],embedded=harness({hostMoves:moves});
    embedded.emit({ev:'feed',which:'home',items:[item(1)],next:null});
    embedded.press('video:'+item(1).id);await flush(embedded);
    embedded.press('player:stop');await flush(embedded);
    assert.deepStrictEqual(moves,[[0,1],[1,0]]);
    assert.strictEqual(embedded.commandsOf('stop').length,1);assert.strictEqual(embedded.state.mode,'home');
    embedded.press('video:'+item(1).id);await flush(embedded);
    embedded.history.shown(0);await flush(embedded);
    assert.deepStrictEqual(moves,[[0,1],[1,0],[0,1]]);assert.strictEqual(embedded.commandsOf('stop').length,1);
    assert.strictEqual(embedded.state.mode,'home');
    const h = harness();
    assert.strictEqual(h.last('hello').app, '9.8.7-test');
    ['status', 'positions', 'auth_status', 'account', 'feed'].forEach(cmd => assert(h.last(cmd), cmd));
    assert.strictEqual(h.state.auth.state, 'unknown');
    safeTargets(h);
    const rows = [0, 1, 2, 3, 4, 5].map(n => item(n));
    h.emit({ ev: 'feed', which: 'home', items: rows, next: 'first-cursor' });
    assert.strictEqual(h.state.items.length, 6); safeTargets(h);
    h.land('video:'+item(5).id); assert.strictEqual(h.state.offset, 2);
    assert.strictEqual(h.last('feed').cursor, 'first-cursor'); assert.strictEqual(h.last('feed').append, true);
    h.emit({ ev: 'feed', which: 'home', items: [item(5), item(6), item(7), item(8), item(9)], next: 'second-cursor', append: true });
    assert.strictEqual(h.state.items.length, 10, 'deduplicate cursor overlap');
    assert.strictEqual(h.state.offset, 2, 'background append preserves the current viewport');
    assert.strictEqual(h.state.focus, 'video:' + item(5).id);
    h.land('video:'+item(9).id); assert.strictEqual(h.state.offset, 6);
    h.emit({ ev: 'feed', which: 'home', items: [], error: 'Connection interrupted', append: true });
    assert.strictEqual(h.state.items.length, 10, 'keep loaded videos after append failure');
    h.press('feed:refresh'); assert.strictEqual(h.last('feed').cursor, 'second-cursor');
    h.emit({ ev: 'feed', which: 'home', items: [item(10), item(11)], next: null, append: true });
    assert.strictEqual(h.state.offset, 6); assert.strictEqual(h.state.items.length, 12);
    assert(!h.targets().some(t => t.key === 'page:next'), 'no enabled next target on final page');
    assert(h.swipe(-100)); assert.strictEqual(h.state.focus,'video:'+item(8).id);
    h.land('video:' + item(5).id);
    h.press('feed:details'); assert(h.state.detail.text.indexOf(item(5).title) >= 0, 'details retain the last focused tile');
    h.back(); h.land('video:' + item(5).id);
    h.emit({ ev: 'positions', items: [{ id: item(5).id, ms: 124000, total: 600000, done: false }] });
    h.press('video:' + item(5).id);
    assert.strictEqual(h.state.focus, 'player:stop');
    assert.strictEqual(h.last('play').at, 124000); assert.strictEqual(h.state.elapsed, 124000);
    h.emit({ ev: 'state', state: 'playing', id: item(5).id, title: item(5).title, buffering: false });
    assert(h.videos.length > 0); safeTargets(h);
    h.emit({ ev: 'time', elapsed: 15000, total: 600000 });
    h.press('player:rw'); assert.strictEqual(h.last('seek').ms, 5000);
    h.press('player:rw'); assert.strictEqual(h.last('seek').ms, 0);
    h.press('player:ff'); assert.strictEqual(h.last('seek').ms, 10000);
    h.emit({ ev: 'time', elapsed: 599500, total: 600000 });
    h.press('player:ff'); assert.strictEqual(h.last('seek').ms, 599000);
    h.press('player:toggle'); assert.strictEqual(h.last('pause').cmd, 'pause');
    h.emit({ ev: 'state', state: 'paused', id: item(5).id });
    h.press('player:toggle'); assert(h.last('resume'));
    h.press('player:details'); assert(h.state.detail.text.indexOf(item(5).title) >= 0);
    assert.strictEqual(h.last('video').on, false, 'detail view hides video');
    safeTargets(h); h.back(); assert.strictEqual(h.state.mode, 'player');
    const stops = h.commandsOf('stop').length, signouts = h.commandsOf('sign_out').length;
    h.press('player:back'); assert.strictEqual(h.state.mode, 'home'); assert.strictEqual(h.state.offset, 5);
    assert.strictEqual(h.state.focus, 'video:' + item(5).id, 'back restores the selected video');
    assert.strictEqual(h.commandsOf('stop').length, stops, 'browsing keeps audio');
    assert.strictEqual(h.commandsOf('sign_out').length, signouts);
    assert(h.targets().some(t => t.key === 'mini:open'));
    h.press('mini:open'); assert.strictEqual(h.state.mode, 'player');
    h.visibility(false, true); assert.strictEqual(h.last('video').on, false);
    assert.strictEqual(h.commandsOf('pause').length, 1, 'hiding does not pause audio');
    h.visibility(true, false); assert.strictEqual(h.last('video').on, false, 'HMI popup hides video');
    h.visibility(true, true); assert.strictEqual(h.last('video').on, true);
    h.moving = true; h.tick(); assert.strictEqual(h.last('video').on, false); assert(!h.state.videoVisible);
    h.moving = false; h.tick(); assert.strictEqual(h.last('video').on, true);
    h.press('player:channel'); assert.strictEqual(h.last('feed').owner_id, -42); assert.strictEqual(h.last('feed').which, 'channel');
    h.emit({ ev: 'feed', which: 'channel', owner_id: -99, items: [item(20)] }); assert(h.state.loading, 'ignore response for other channel');
    h.emit({ ev: 'feed', which: 'channel', owner_id: -42, items: [item(20)] }); assert.strictEqual(h.state.items[0].id, item(20).id);
    h.back(); assert.strictEqual(h.state.mode, 'player');
    const windowCounts=[h.openCalls||0,h.closed||0];
    h.press('player:stop'); assert(h.last('stop')); assert.strictEqual(h.state.player.state, 'idle');
    assert.strictEqual(h.state.mode,'home');
    assert.deepStrictEqual([h.openCalls||0,h.closed||0],windowCounts,'close video within the current window');
    h.press('nav:subscriptions');
    h.emit({ ev: 'account', connected: false, network: 'direct' });
    h.emit({ ev: 'feed', which: 'subscriptions', items: [], error: 'Войдите в VK, чтобы открыть этот раздел' });
    safeTargets(h); assert(h.targets().some(t => t.key === 'feed:signin'));
    h.moving = true; h.press('feed:signin'); assert(!h.last('auth_start'), 'QR login begins only parked');
    h.moving = false; h.advance(7000); h.press('feed:signin');
    assert.strictEqual(h.state.mode, 'profile'); assert.strictEqual(h.state.auth.state, 'starting'); assert(!h.state.account.connected);
    assert(!h.targets().some(t => t.key === 'profile:phone'), 'profile contains account login without the phone-video tile');
    const url = 'https://qr.vk.ru/ca?q=demo_' + '1234567890'.repeat(14);
    h.emit({ ev: 'auth', state: 'waiting', url, expires: 180 });
    assert(!h.state.account.connected, 'waiting QR must not claim a connected account'); safeTargets(h);
    h.emit({ ev: 'auth', state: 'code_required', url, expires: 170 });
    h.spellValue = '12 34 56'; h.press('auth:code'); await flush(h);
    assert.strictEqual(h.last('auth_code').code, '123456');
    h.emit({ ev: 'auth', state: 'code_required', url, expires: 160 });
    let finishSpell; h.spellPending = new Promise(resolve => { finishSpell = resolve; });
    h.press('auth:code'); const codes = h.commandsOf('auth_code').length;
    h.press('auth:cancel'); finishSpell('654321'); await flush(h); h.spellPending = null;
    assert.strictEqual(h.commandsOf('auth_code').length, codes, 'do not submit a code after cancellation');
    h.advance(7000); h.press('auth:start');
    h.emit({ ev: 'auth', state: 'waiting', url, expires: 2 }); h.advance(3000);
    assert.strictEqual(h.state.auth.state, 'expired'); assert.strictEqual(h.state.focus, 'auth:start');
    h.press('auth:start'); h.emit({ ev: 'auth', state: 'signed_in', name: 'Verified test account' });
    assert.strictEqual(h.state.account.connected, true); assert.strictEqual(h.state.auth.state, 'signed_in'); safeTargets(h);
    assert(!h.targets().some(t => t.key === 'profile:phone'), 'the phone-video tile stays absent after login');
    h.advance(7000); h.press('profile:library'); assert.strictEqual(h.last('feed').which, 'watch_later');
    h.emit({ ev: 'feed', which: 'watch_later', items: [item(33)] });
    h.press('library:tab:history'); assert.strictEqual(h.last('feed').which, 'history');
    h.emit({ ev: 'feed', which: 'history', items: [item(34)] }); safeTargets(h);
    h.attachController();
    const ring = h.targets().map(t => t.key), firstTab = ring.indexOf('library:tab:history');
    const card = ring.indexOf('video:' + item(34).id);
    assert(card > ring.indexOf('library:vk_history') && card > firstTab);
    h.controller.focusPage(ring[firstTab]);
    for (let i = firstTab + 1; i <= card; i++) { h.rotate(1); assert.strictEqual(h.state.focus, ring[i]); }
    for (let i = card - 1; i >= firstTab; i--) { h.rotate(-1); assert.strictEqual(h.state.focus, ring[i]); }
    h.press('library:tab:saved'); assert.strictEqual(h.last('feed').which, 'favorites');
    h.press('library:favorites'); h.emit({ ev: 'feed', which: 'favorites', items: [item(35)] });
    h.press('video:' + item(35).id); h.emit({ ev: 'state', state: 'playing', id: item(35).id });
    h.press('player:favorite'); h.emit({ ev: 'favorite', id: item(35).id, on: false });
    h.back(); assert.strictEqual(h.state.items.length, 0, 'unfavorite removes the tile on return');
    h.press('nav:search'); h.spellValue = 'Первый запрос'; h.press('search:input'); await flush(h);
    h.spellValue = 'Второй запрос'; h.press('search:input'); await flush(h);
    h.emit({ ev: 'results', q: 'Первый запрос', items: [item(50)] }); assert(h.state.loading, 'ignore old search');
    h.emit({ ev: 'results', q: 'Второй запрос', items: [item(51)], next: 'search-cursor' }); assert.strictEqual(h.state.items[0].id, item(51).id);
    h.land('feed:more'); assert.strictEqual(h.last('search').cursor, 'search-cursor');
    h.emit({ ev: 'results', q: 'Второй запрос', items: [item(52)], append: true, next: null });
    assert.strictEqual(h.state.items.length, 2); assert.strictEqual(h.state.page, 0);
    h.emit({ ev: 'results', q: 'Телефон', items: [item(53)], phone: true }); assert.strictEqual(h.state.query, 'Телефон');
    h.press('search:phone'); assert.strictEqual(h.state.mode, 'phone'); assert(h.last('remote'));
    h.emit({ ev: 'remote', url: 'http://192.168.1.10/demo', expires: 60 }); safeTargets(h);
    h.back(); assert.strictEqual(h.state.mode, 'search'); assert.strictEqual(h.state.query, 'Телефон');
    h.press('nav:settings'); assert(h.last('cache_status')); safeTargets(h);
    h.press('quality:720'); assert.strictEqual(h.state.quality, '720'); assert.strictEqual(h.setting[1], '720');
    h.advance(7000); h.press('network:wireguard'); assert.strictEqual(h.last('network').mode, 'wireguard');
    h.emit({ ev: 'account', connected: true, network: 'wireguard', name: 'Verified test account' });
    h.advance(7000); h.press('cache:clear'); assert(h.state.cache.busy);
    h.emit({ ev: 'cache', bytes: 0, cleared: true }); assert.strictEqual(h.state.cache.busy, false);
    h.advance(7000); h.press('nav:profile'); h.press('auth:logout'); assert.strictEqual(h.commandsOf('sign_out').length, 1);
    h.emit({ ev: 'auth', state: 'signed_out' }); assert.strictEqual(h.state.account.connected, false);
    h.advance(7000); h.press('nav:home'); assert(h.state.loading); h.advance(66000);
    assert(!h.state.loading); assert(h.state.error); h.press('feed:refresh');
    h.emit({ ev: 'feed', which: 'home', items: null }); assert(h.state.error.indexOf('неполный') >= 0);
    h.emit({ ev: 'disconnected' }); assert(!h.state.connected); safeTargets(h);
    h.emit({ ev: 'connected' }); assert(h.state.loading); assert.strictEqual(h.last('feed').which, 'home');
    h.emit({ ev: 'feed', which: 'home', items: [] }); assert.strictEqual(h.state.error, '');

    const old = harness();
    old.emit({ ev: 'error', msg: 'Неизвестная команда' });
    assert(old.state.loading, 'an optional command unsupported by an old service does not poison the feed');
    old.emit({ ev: 'feed', which: 'home', items: [item(60)] });
    old.emit({ ev: 'account', connected: false, network: 'direct' });
    old.press('nav:subscriptions');
    const feedsBefore = old.commandsOf('feed').length;
    old.emit({ ev: 'feed', which: 'subscriptions', items: [item(61)] });
    assert.strictEqual(old.state.items.length, 0, 'an old service cannot present public recommendations as personal subscriptions');
    assert.strictEqual(old.commandsOf('feed').length, feedsBefore);
    old.press('nav:profile'); old.press('auth:start'); old.advance(31000);
    assert.strictEqual(old.state.auth.state, 'error'); assert(old.targets().some(t => t.key === 'auth:start'));
    old.press('auth:start'); old.emit({ ev: 'auth', state: 'code_required', url, expires: 60 });
    let delayedCode; old.spellPending = new Promise(resolve => { delayedCode = resolve; }); old.press('auth:code');
    old.moving = true; delayedCode('123456'); await flush(old); assert(!old.last('auth_code'), 'never submit a keyboard code while moving');
    old.advance(7000); old.press('nav:settings'); old.press('cache:clear');
    old.emit({ ev: 'cache', bytes: 1000 }); assert(old.state.cache.busy, 'late cache status must not complete cache clear');
    old.emit({ ev: 'cache', bytes: 1000, cleared: false }); assert(old.state.cache.error, 'report unconfirmed cache deletion');
    old.press('cache:clear'); old.advance(21000); assert(!old.state.cache.busy); assert(old.state.cache.error);
    const resumed = harness();
    resumed.emit({ ev: 'state', state: 'playing', id: item(70).id, title: 'Already playing' });
    resumed.press('mini:open'); assert.strictEqual(resumed.state.currentItem.id, item(70).id, 'attach to a service already playing');
    resumed.press('player:details'); assert(resumed.state.detail.text.indexOf('Already playing') >= 0); resumed.back();
    resumed.spellPending = new Promise(() => {}); resumed.actions.search(); resumed.tick();
    assert.strictEqual(resumed.last('video').on, false, 'native speller hides video even before HMI focus event');
    const order = harness();
    order.emit({ev:'favorites',ids:[item(80).id,'invalid']});
    assert(order.state.favorites[item(80).id]);assert(!order.state.favorites.invalid);
    order.press('nav:profile');order.press('auth:start');
    order.emit({ev:'auth',state:'waiting',url,expires:180});
    order.emit({ev:'account',connected:true,user_id:5,network:'direct',name:'First User'});
    order.emit({ev:'auth',state:'signed_in',name:'First User'});
    assert.strictEqual(order.state.focus,'profile:subscriptions','real account-before-auth event order keeps focus on a reachable control');
    order.press('profile:subscriptions');
    order.emit({ev:'feed',which:'subscriptions',items:[item(81)]});
    order.emit({ev:'account',connected:true,user_id:9,network:'direct',name:'Second User'});
    assert.strictEqual(order.state.items.length,0,'account change clears private tiles before loading another account');
    assert(order.state.loading);
    order.emit({ev:'feed',which:'subscriptions',items:[]});
    order.press('nav:library');order.emit({ev:'feed',which:'history',items:[]});
    order.press('nav:home');order.emit({ev:'feed',which:'home',items:[item(82)]});
    order.press('video:'+item(82).id);order.emit({ev:'state',state:'playing',id:item(82).id});
    order.press('nav:library');assert(order.state.loading,'local history refreshes after new playback');
    console.log('PASS: actual UI targets, navigation, partial-page cursors, overlap, retry, positions, playback, controller focus, channel, background audio, visibility, QR/code/cancel/expiry/sign-out, keyboard search, phone, settings, reconnect');

    const cv = new Recorder(1600, 530), text = 'Очень длинный заголовок. '.repeat(80) + 'https://example.invalid/' + 'x'.repeat(300);
    const wrapped = View.wrap(cv, text, 28, 800);
    assert.strictEqual(wrapped.join('').replace(/\s/g, ''), text.replace(/\s/g, ''), 'wrap retains every character');
    wrapped.forEach(line => assert(cv.textWidth(line, 28, { literal: true }) <= 800));
    assert.strictEqual(View.clock(3723000), '1:02:03'); assert.strictEqual(View.clock(-100), '0:00');
    assert(View.officialUrl('https://qr.vk.ru/ca?q=demo'));
    ['https://qr.vk.ru.evil.test/x', 'https://qr.vk.ru@evil.test/x', 'http://qr.vk.ru/x', 'https://evil.test/x', 'https://qr.vk.ru/\\evil'].forEach(url => assert(!View.officialUrl(url)));
    [30, 80, 180, 400, 650, 1000].forEach(length => {
        const matrix = View.encodeQR('https://qr.vk.ru/ca?q=' + 'a'.repeat(length));
        assert(matrix.length >= 21 && (matrix.length - 17) % 4 === 0);
        matrix.forEach(row => { assert.strictEqual(row.length, matrix.length); row.forEach(cell => assert.strictEqual(typeof cell, 'boolean')); });
        assert(matrix[0][0] && matrix[6][6] && !matrix[1][1], 'real QR finder pattern');
    });
    console.log('PASS: unabridged wrapping, long official QR URLs, rejected lookalike/login URLs, duration formatting, Node 8 compatible');
})().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
