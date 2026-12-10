'use strict';
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const Offline = require('../service/offline').Offline, U = require('../service/util');

const MIB = 1024 * 1024;
const nodeDelay = ms => new Promise(resolve => setTimeout(resolve, ms));
const track = id => ({type: 'track', id: String(id), title: 'Трек ' + id, artist: 'Группа', durationMs: 40000,
    artistId: '123', albumId: '456', cover: 'https://avatars.yandex.net/get-music/1/300x300?sign=secret-cover',
    available: true, arbitrary: 'secret-item'});
const ids = n => Array.from({length: n}, (_, i) => String(n - i));
const mode = name => fs.statSync(name).mode & 0o777;
const text = file => fs.readFileSync(file, 'utf8');

function deferred() {
    let resolve, reject;
    const promise = new Promise((r, j) => { resolve = r; reject = j; });
    return {promise, resolve, reject};
}

async function until(test, description) {
    const end = Date.now() + 5000;
    while (!test()) {
        if (Date.now() > end) throw new Error('Timed out: ' + description);
        await nodeDelay(3);
    }
}

function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yamusic-offline-'));
    fs.chmodSync(root, 0o711);
    const cache = path.join(root, 'cache');
    fs.mkdirSync(cache, 0o711);
    const f = {root, cache, account: {connected: true, uid: '101', serial: 1, plus: true}, calls: [],
        events: [], likes: [], sizes: {}, gates: new Map(), cancelled: [], quality: 'nq', busy: false, running: 0};
    f.backend = async function(method, args, owner) {
        const uid = f.account.uid;
        f.calls.push({method, args, owner, uid});
        assert(/^offline-/.test(owner));
        assert.strictEqual(++f.running, 1, 'one background provider job, including the retiring writer');
        try {
            assert(!f.networkOff, 'unexpected network access');
            if (method === 'liked_ids') return f.getLikes ? await f.getLikes() : {complete: true, ids: f.likes};
            if (method === 'tracks') {
                assert(args.ids.length <= 30);
                return f.getTracks ? await f.getTracks(args.ids) : {items: args.ids.map(track).reverse()};
            }
            assert.strictEqual(method, 'download');
            const gate = f.gates.get(args.id);
            if (gate) {
                fs.writeFileSync(args.path + '.part', 'unfinished');
                await gate.promise;
                fs.unlinkSync(args.path + '.part');
            }
            const error = f.downloadError && f.downloadError(args.id);
            if (error) { fs.writeFileSync(args.path + '.part', 'partial'); throw error; }
            const content = 'MP3 fixture ' + uid + '/' + args.id + ' ' + args.quality;
            const size = f.sizes[args.id] || Buffer.byteLength(content);
            if (args.budgetBytes !== undefined && size > args.budgetBytes) return {requiredBytes: size};
            fs.writeFileSync(args.path, content, {mode: 0o600});
            fs.truncateSync(args.path, size); // Sparse fixtures exercise the actual MiB limits.
            return {durationMs: 41000, bytes: size, source: {codec: 'mp3', quality: 'nq', requestedQuality: args.quality,
                fallback: args.quality !== 'nq', measuredBitrateKbps: 192, url: 'https://cdn.invalid/secret-stream',
                access_token: 'secret-oauth'}};
        } finally { f.running--; }
    };
    f.open = () => {
        f.off = new Offline({root, cacheDir: cache, uid: () => process.getuid(), account: () => f.account,
            call: f.backend, cancel: owner => { f.cancelled.push(owner); return f.cancelExit; }, emit: e => f.events.push(e),
            log: () => {}, busy: () => f.busy, quality: () => f.quality});
    };
    f.ready = id => f.off.snapshot().readyIds.indexOf(String(id)) >= 0;
    f.callsOf = method => f.calls.filter(call => call.method === method);
    f.downloads = () => f.callsOf('download').map(call => call.args.id);
    f.bank = uid => path.join(root, 'offline', uid || f.account.uid);
    f.target = id => path.join(cache, id + '-nq', 'audio.mp3');
    f.add = async id => { f.off.add([track(id)]); await until(() => f.ready(id), 'manual ' + id); };
    f.configure = v => f.off.configure(v);
    f.open();
    return f;
}

async function withFixture(work) {
    const f = fixture();
    try { await work(f); }
    finally {
        f.gates.forEach(gate => gate.resolve());
        await f.off.close();
        U.remove(f.root);
    }
}

async function restartAndCache(f) {
    const other = path.join(f.cache, 'unrelated-file');
    fs.writeFileSync(other, 'keep');
    f.quality = 'lossless';
    const artwork='https://music-avatars.music.yandex.net/get-music-content/42/300x300?w=300&h=300';
    f.off.add([Object.assign(track('81'),{cover:artwork+'&sign=secret-cover#private'})]);
    await until(()=>f.ready('81'),'manual cover');
    const catalog=require('../service/offline').catalog;
    for(const url of ['http://music-avatars.music.yandex.net/x','https://music-avatars.music.yandex.net.example.invalid/x',
        'https://user@music-avatars.music.yandex.net/x','https://music-avatars.music.yandex.net:8000/x'])
        assert.strictEqual(catalog({id:'81',cover:url}).cover,'');
    const master = path.join(f.bank(), '81.mp3'), index = path.join(f.bank(), 'index.json');
    const stored = text(index);
    assert(!/secret-|access_token|https:\/\/cdn/.test(stored), 'only catalog and source display fields persist');
    assert.strictEqual(mode(path.dirname(f.bank())), 0o700);
    assert.strictEqual(mode(f.bank()), 0o700);
    assert.strictEqual(mode(index), 0o600);
    assert.strictEqual(mode(master), 0o644);
    await f.configure({enabled: true, limitMb: 3072, mode: 'offline'});
    await f.off.close();
    f.networkOff = true;
    f.account.serial++;
    f.account.plus = false;
    f.open();
    const before = f.calls.length, s = f.off.snapshot();
    assert.deepStrictEqual([s.count, s.enabled, s.limitMb, s.mode], [1, true, 3072, 'offline']);
    assert.deepStrictEqual(f.off.browse(0).items.map(i => i.id), ['81']);
    assert.strictEqual(f.off.browse(0).items[0].cover,artwork,'offline art survives a restart and retains its requested size');
    const file = f.target(81), info = await f.off.materialize('81', 'nq', file);
    assert.strictEqual(info.path, file);
    assert.strictEqual(info.durationMs, 41000);
    assert.deepStrictEqual([info.source.codec, info.source.quality, info.source.requestedQuality, info.source.fallback],
        ['mp3', 'nq', 'lossless', true]);
    assert.strictEqual(mode(file), 0o644);
    for (const p of [f.root, f.cache, path.dirname(file)]) assert(mode(p) & 0o001, 'the decoder can traverse ' + p);
    assert.strictEqual(fs.statSync(master).ino, fs.statSync(file).ino);
    U.remove(path.dirname(file)); // Player.trim removes its own entry.
    assert(f.ready(81));
    const link = fs.linkSync;
    try {
        fs.linkSync = () => { throw U.error('cross-device', 'EXDEV'); };
        assert(await f.off.materialize('81', 'lossless', file));
        assert.notStrictEqual(fs.statSync(master).ino, fs.statSync(file).ino);
        assert.strictEqual(text(file), text(master));
    } finally { fs.linkSync = link; }
    await f.off.beforePlayback('81', 'lossless');
    assert.strictEqual(await f.off.materialize('404', 'nq', f.target(404)), null);
    assert.strictEqual(f.calls.length, before);
    await f.off.remove('81');
    assert(!fs.existsSync(master));
    await f.off.clear();
    assert.strictEqual(text(other), 'keep');
    assert.strictEqual(text(file), 'MP3 fixture 101/81 lossless');
}

async function batchAndOwnership(f) {
    f.likes = ids(65);
    await f.add('33');
    await f.configure({enabled: true, limitMb: 250});
    await until(() => f.off.snapshot().count === 65, 'all three metadata pages');
    assert.strictEqual(f.callsOf('liked_ids').length, 1);
    assert.strictEqual(f.callsOf('download')[0].args.verifiedTrack, undefined, 'manual IPC titles cannot supply native tags');
    assert(f.callsOf('download').slice(1).every(c => c.args.verifiedTrack.id === c.args.id));
    assert.deepStrictEqual(f.callsOf('tracks').map(c => c.args.ids.length), [30, 30, 4]);
    assert.deepStrictEqual(f.downloads().slice(1), f.likes.filter(id => id !== '33'));
    const pages = [0, 1, 2].map(n => f.off.browse(n));
    assert.deepStrictEqual(pages.map(p => [p.items.length, p.more]), [[30, true], [30, true], [5, false]]);
    assert.deepStrictEqual([].concat.apply([], pages.map(p => p.items.map(i => i.id))), f.likes);
    f.off.add([track(61)]); // Promote an existing auto download.
    f.likes = ['67', '66', '65'];
    f.off.syncLikes();
    await until(() => f.ready(67) && f.ready(66), 'new likes');
    assert.deepStrictEqual(f.off.snapshot().readyIds.sort(), ['33', '61', '65', '66', '67']);
    assert.strictEqual(f.off.browse(0).items.find(i => i.id === '33').liked, false);
    assert.deepStrictEqual(f.callsOf('tracks').slice(-1)[0].args.ids, ['67', '66']);
    const before = f.downloads().length;
    f.quality = 'lossless';
    f.off.syncLikes();
    await until(() => f.callsOf('liked_ids').length === 3, 'repeat snapshot');
    await nodeDelay(10);
    assert.strictEqual(f.downloads().length, before);
    assert.strictEqual(f.callsOf('tracks').length, 4);
    const s = f.off.snapshot();
    assert(s.usedBytes > s.autoBytes);
    assert(f.events.some(e => e.ev === 'offline' && e.progress.phase === 'download'));
}

async function incompleteAndRestart(f) {
    f.likes = ['82', '81'];
    await f.configure({enabled: true});
    await until(() => f.off.snapshot().count === 2, 'initial snapshot');
    f.getLikes = () => ({complete: false, ids: []});
    f.off.syncLikes();
    await until(() => !!f.off.snapshot().error, 'partial ID snapshot');
    assert(f.ready(82) && f.ready(81));
    f.getLikes = null;
    f.likes = ids(33);
    f.getTracks = batch => {
        if (batch.length === 3) throw U.error('broken second page', 'NETWORK');
        return {items: batch.map(track)};
    };
    f.off.syncLikes();
    await until(() => /second page/.test(f.off.snapshot().error), 'failed metadata page');
    assert(f.ready(82) && f.ready(81));
    f.getTracks = batch => ({items: batch.filter(id => id !== '10').map(track)});
    f.off.syncLikes();
    await until(() => f.ready(1), 'known additions from an incomplete response');
    assert(f.ready(82) && f.ready(81), 'no eviction from an incomplete snapshot');
    f.getTracks = null;
    f.off.syncLikes();
    await until(() => f.ready(10) && !f.ready(81), 'complete snapshot reconciled');
    assert(!f.ready(82));
    await f.add('550');
    await f.configure({mode: 'offline'});
    await f.off.close();
    const bank = f.bank();
    fs.unlinkSync(path.join(bank, '550.mp3'));
    fs.truncateSync(path.join(bank, '1.mp3'), 1);
    fs.writeFileSync(path.join(bank, '500.mp3'), 'unindexed');
    fs.writeFileSync(path.join(bank, '3.mp3.part'), 'interrupted');
    fs.writeFileSync(path.join(bank, 'index.json.tmp'), 'interrupted');
    const stage = path.join(f.root, 'offline-staging');
    fs.mkdirSync(stage, 0o700);
    fs.writeFileSync(path.join(stage, 'audio.mp3.meta-temp.part'), 'interrupted');
    f.open();
    assert(!f.ready(550) && !f.ready(1) && !fs.existsSync(stage));
    ['500.mp3', '1.mp3', '3.mp3.part', 'index.json.tmp'].forEach(name => assert(!fs.existsSync(path.join(bank, name))));
    await f.configure({mode: 'online'});
    await until(() => f.ready(1) && f.ready(550), 'restore missing manual and auto masters');
}

async function quota(f) {
    for (let i = 1; i <= 6; i++) f.sizes[i] = 56 * MIB;
    f.likes = ['1', '2', '3', '4', '5', '6'];
    await f.configure({enabled: true, limitMb: 500});
    await until(() => f.off.snapshot().count === 6, 'populate large sparse masters');
    f.off.add([track(6)]);
    await f.off.materialize('1', 'nq', f.target(1));
    assert.strictEqual(f.off.snapshot().autoBytes, 280 * MIB);
    await f.configure({limitMb: 250});
    await nodeDelay(10);
    assert.strictEqual(f.off.snapshot().autoBytes, 224 * MIB);
    assert(f.ready(6) && f.ready(1), 'manual ownership and recently played data survive LRU trim');
    f.likes.unshift('7');
    f.sizes[7] = 48 * MIB;
    f.off.syncLikes();
    await until(() => f.ready(7), 'newest like replaces older auto data');
    const attempts = f.callsOf('download').filter(c => c.args.id === '7');
    assert.deepStrictEqual(attempts.map(c => c.args.budgetBytes / MIB), [26, 82]);
    assert(f.off.snapshot().autoBytes <= 250 * MIB);
    assert(f.ready(6));
    f.likes = [];
    f.off.syncLikes();
    await until(() => f.off.snapshot().count === 1, 'confirmed complete unlike');
    assert(f.ready(6));
    assert.strictEqual(f.off.snapshot().autoBytes, 0);
    for (const mb of [0, 250, 500, 1024, 2048, 3072, 4096]) await f.configure({enabled: false, limitMb: mb});
    assert.throws(() => f.off.configure({limitMb: 100}), /настройки/);
}

async function foregroundAndClose(f) {
    f.busy = true;
    f.off.add([track(1), track(2)]);
    await nodeDelay(15);
    assert.deepStrictEqual(f.calls, []);
    const gate = deferred();
    f.gates.set('1', gate);
    f.busy = false;
    await until(() => f.downloads().length === 1, 'start after foreground');
    const first = f.callsOf('download')[0], part = first.args.path + '.part';
    assert(f.off.snapshot().progress.bytes > 0);
    f.gates.delete('1');
    const nextGate = deferred();
    f.gates.set('2', nextGate);
    f.busy = true;
    let done = false;
    const yielding = f.off.beforePlayback('88', 'nq').then(() => { done = true; });
    await nodeDelay(10);
    assert(!done && fs.existsSync(part), 'wait for the retired writer before removing staging');
    assert.deepStrictEqual(f.cancelled, [first.owner]);
    gate.resolve(); // The cancelled writer returns success late.
    await yielding;
    assert(!f.ready(1) && !fs.existsSync(path.dirname(part)));
    await nodeDelay(12);
    assert.strictEqual(f.downloads().length, 1);
    f.busy = false;
    await until(() => f.downloads().length === 3, 'retry paused manual and begin next');
    f.busy = true;
    const adopting = f.off.beforePlayback('2', 'lossless');
    assert.strictEqual(f.cancelled.length, 1);
    nextGate.resolve();
    await adopting;
    assert(f.ready(2));
    assert(await f.off.materialize('2', 'lossless', f.target(2)));
    assert.strictEqual(f.downloads().filter(id => id === '2').length, 1);

    f.busy = false;
    const lastGate = deferred();
    f.gates.set('3', lastGate);
    f.off.add([track(3), track(4)]);
    await until(() => f.downloads().indexOf('3') >= 0, 'closing writer');
    const closing = f.off.close();
    assert.strictEqual(f.off.close(), closing);
    assert(fs.existsSync(f.callsOf('download').slice(-1)[0].args.path + '.part'));
    lastGate.resolve();
    await closing;
    await nodeDelay(15);
    assert(f.downloads().indexOf('4') < 0);
    assert(!fs.existsSync(path.join(f.root, 'offline-staging')));
}

async function accounts(f) {
    await f.add(7);
    const gate = deferred();
    f.gates.set('8', gate);
    f.off.add([track(8)]);
    await until(() => f.downloads().indexOf('8') >= 0, 'account A writer');
    const old = f.callsOf('download').slice(-1)[0];
    f.account = {connected: false, serial: 2};
    const draining = f.off.changedAccount();
    assert.strictEqual(f.off.snapshot().count, 0);
    assert.deepStrictEqual(f.off.browse(0).items, []);
    assert.strictEqual(await f.off.materialize(7, 'nq', f.target(7)), null);
    assert(f.cancelled.indexOf(old.owner) >= 0);
    f.account = {connected: true, uid: '202', serial: 3, plus: false};
    f.off.changedAccount();
    f.off.add([track(7)]);
    await nodeDelay(10);
    assert.strictEqual(f.callsOf('download').length, 2);
    gate.resolve();
    await draining;
    assert(!f.ready(7) && !f.ready(8));
    assert(!fs.existsSync(path.join(f.bank('101'), '8.mp3')), 'late result cannot enter its old store');
    f.account.plus = true;
    await f.off.changedAccount();
    await until(() => f.ready(7), 'account B download');
    assert(text(path.join(f.bank(), '7.mp3')).indexOf('202/7') >= 0);
    await f.off.clear();
    assert(!f.ready(7));
    assert(fs.existsSync(path.join(f.bank('101'), '7.mp3')));
    f.account = {connected: true, uid: '101', serial: 4, plus: false};
    assert(f.ready(7), 'local lookup notices scope changes even before a notification');
    assert(text((await f.off.materialize(7, 'nq', f.target(7))).path).indexOf('101/7') >= 0);
}

async function reauthenticationDuringCopy(f) {
    await f.add(1);
    const link = fs.linkSync, copy = fs.copyFile, gate = deferred();
    let started;
    try {
        fs.linkSync = () => { throw U.error('cross-device', 'EXDEV'); };
        fs.copyFile = (source, target, flags, cb) => {
            fs.copyFileSync(source, target, flags); started = target;
            gate.promise.then(() => cb(null));
        };
        const publication = f.off.materialize(1, 'nq', f.target(1));
        assert(started && fs.existsSync(started));
        f.account.serial++;
        await f.off.changedAccount();
        assert(f.ready(1));
        gate.resolve();
        assert.strictEqual(await publication, null);
        assert(!fs.existsSync(started) && !fs.existsSync(f.target(1)));
    } finally { gate.resolve(); fs.linkSync = link; fs.copyFile = copy; }
}

async function sameUidAndDamagedIndex(f) {
    await f.add(1);
    const gate = deferred();
    f.gates.set('2', gate);
    f.off.add([track(2)]);
    await until(() => f.downloads().length === 2, 'old serial writer');
    f.account.serial++;
    f.busy = true;
    const retiring = f.off.changedAccount();
    assert(f.ready(1));
    gate.resolve();
    await retiring;
    assert(!f.ready(2) && !fs.existsSync(path.join(f.bank(), '2.mp3')));
    await f.off.close();
    const index = path.join(f.bank(), 'index.json'), master = path.join(f.bank(), '1.mp3');
    fs.writeFileSync(index, '{damaged');
    f.open();
    assert(f.off.snapshot().error && !f.ready(1));
    assert(fs.existsSync(master), 'a damaged index alone must not destroy saved music');
    assert.throws(() => f.off.add([track(2)]), /индекс/);
    await f.off.clear();
    assert(!fs.existsSync(master) && !f.off.snapshot().error);
    f.busy = false;
    await f.add(3);
}

async function cancelDiscoveryAndClear(f) {
    const gate = deferred();
    f.getLikes = () => gate.promise;
    await f.configure({enabled: true});
    await until(() => f.callsOf('liked_ids').length === 1, 'likes lookup');
    const owner = f.calls[0].owner;
    const clearing = f.off.clear();
    assert(f.cancelled.indexOf(owner) >= 0);
    gate.resolve({complete: true, ids: ['1']});
    await clearing;
    await nodeDelay(12);
    assert.deepStrictEqual(f.downloads(), []);

    f.getLikes = () => ({complete: true, ids: ['1']});
    const write = deferred();
    f.gates.set('1', write);
    f.off.syncLikes();
    await until(() => f.downloads().length === 1, 'auto writer');
    const part = f.callsOf('download')[0].args.path + '.part';
    const shrinking = f.configure({limitMb: 250});
    assert(fs.existsSync(part));
    write.resolve();
    await shrinking;
    assert(!fs.existsSync(part) && !f.ready(1));
}

async function separateWorkerExit(f) {
    const call = deferred(), exiting = deferred();
    f.gates.set('99', call);
    f.cancelExit = exiting.promise;
    f.off.add([track(99), track(100)]);
    await until(() => f.downloads().length === 1, 'writer started');
    const part = f.callsOf('download')[0].args.path + '.part';
    const closing = f.off.close();
    call.reject(U.error('request cancelled before exit notification', 'CANCELLED'));
    await nodeDelay(10);
    assert(fs.existsSync(part), 'a separate asynchronous cancellation barrier is honored');
    fs.appendFileSync(part, 'last write');
    exiting.resolve();
    await closing;
    assert(!fs.existsSync(part));
    assert.deepStrictEqual(f.downloads(), ['99']);
}

async function disableChoices(f) {
    f.likes = ['1', '2'];
    await f.configure({enabled: true});
    await until(() => f.off.snapshot().count === 2, 'two auto downloads');
    f.off.add([Object.assign(track(2), {available: false})]);
    await f.configure({enabled: false, onDisable: 'remove'});
    assert.deepStrictEqual(f.off.snapshot().readyIds, ['2']);
    await f.configure({enabled: true});
    await until(() => f.ready(1), 'enabled again');
    await f.configure({enabled: false, onDisable: 'keep'});
    assert.strictEqual(f.off.snapshot().autoBytes, 0);
    f.likes = [];
    await f.configure({enabled: true});
    await until(() => f.callsOf('liked_ids').length === 3, 'retained files promoted to manual');
    assert(f.ready(1) && f.ready(2));
}

async function failedTrackAndRetry(f) {
    f.likes = ['9', '8', '7'];
    f.downloadError = id => id === '9' && U.error('preview', 'PLUS_REQUIRED');
    await f.configure({enabled: true});
    await until(() => f.ready(7), 'continue after a preview-only item');
    assert(!f.ready(9) && f.ready(8));
    assert(!fs.existsSync(path.join(f.bank(), '9.mp3')));
    assert(!fs.existsSync(path.join(f.root, 'offline-staging')));
    f.downloadError = null;
    f.off.syncLikes();
    await until(() => f.ready(9), 'retry missing media after a new snapshot');
    assert.deepStrictEqual(f.downloads(), ['9', '8', '7', '9']);
}

const watchdog = setTimeout(() => { console.error('Offline test did not settle'); process.exit(1); }, 30000);
(async () => {
    for (const check of [restartAndCache, batchAndOwnership, incompleteAndRestart, quota, foregroundAndClose,
        accounts, reauthenticationDuringCopy, sameUidAndDamagedIndex, cancelDiscoveryAndClear, separateWorkerExit,
        disableChoices, failedTrackAndRetry]) {
        await withFixture(check);
        console.log('PASS ' + check.name);
    }
})().then(() => clearTimeout(watchdog), error => {
    clearTimeout(watchdog);
    console.error(error.stack || error);
    process.exitCode = 1;
});
