'use strict';
// Run this test with Node 8 as well as the host Node. All BMW endpoints are explicit fakes.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const cp = require('child_process'), net = require('net');
const api = require('../service/daemon'), core = require('../service/player_core');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-audio-runtime-'));
const addonFile = path.join(temp, 'fake-someip.js'), badAddon = path.join(temp, 'bad-someip.node');
const daemons = [], starts = [];
let releaseConnect, childIndex = 0;

function fakeSomeipModule() {
    const s = { calls: [], available: true, initFailure: '', connectError: '', playFailures: 0, connectGate: null };
    s.buildProxy = async function (description, instance) {
        const kind = description.serviceId === 0xB020 ? 'CommandControl' : 'MediaPlayer';
        s.calls.push({ op: 'buildProxy', kind: kind, instance: instance, id: description.serviceId });
        return {
            async init() {
                s.calls.push({ op: 'init', kind: kind });
                if (kind === 'MediaPlayer' && s.initFailure) throw new Error(s.initFailure);
            },
            subscribe(event) { s.calls.push({ op: 'subscribe', name: event.name }); },
            async isAvailable() { return s.available; },
            async getValue(name) {
                s.calls.push({ op: 'getValue', name: name });
                if (name === 'currentItemTime') return { elapsed: 10000, total: 60000 };
                if(name==='currentItemMetadataConfig')return ['FILE_NAME','DESCRIPTION'];
                if(name==='currentItemMetadata')return s.file?[{key:16,value:{stringValue:s.file}}]:[];
                if(name==='playerState')return s.file?'PLAYER_STATE_PLAY':'PLAYER_STATE_STOP';
                if(name==='listOfMainConnections')return s.connected?[{sourceID:1046,sinkID:1024,connectionState:2,mainConnectionID:9}]:[];
                return [];
            },
            async callMethod(name, args) {
                s.calls.push({ op: name, args: args });
                if (name === 'connect') {
                    if (s.connectGate) await s.connectGate;
                    s.connected=!s.connectError;
                    return { amError: s.connectError || 'E_OK', mainConnectionID: 9 };
                }
                if (name === 'playFile'){
                    if(s.playFailures-- > 0)return {EntError:'FAILED_FIXTURE'};
                    s.file=args.path;return {EntError:'OK'};
                }
                if(name==='disconnect'){s.file=null;s.connected=false;}
                return { amError: 'E_OK', EntError: 'OK' };
            }
        };
    };
    module.exports = s;
}
fs.writeFileSync(addonFile, '(' + fakeSomeipModule.toString() + ')();\n');
fs.writeFileSync(badAddon, 'invalid native fixture\n');
let nativeLoadError;
try { require(badAddon); } catch (error) { nativeLoadError = error; }
assert(nativeLoadError, 'broken native fixture must actually fail to load');
const someip = require(addonFile);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn) {
    const end = Date.now() + 3000;
    while (!fn()) { if (Date.now() > end) throw new Error('audio fixture timed out'); await sleep(5); }
}
async function rejects(promise, pattern) {
    let error;
    try { await promise; } catch (e) { error = e; }
    assert(error, 'Expected rejection: ' + pattern); assert(pattern.test(error.message), error.stack); return error;
}
function remove(file) {
    let stat;
    try { stat = fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
    if (stat.isDirectory()) {
        fs.readdirSync(file).forEach(name => remove(path.join(file, name))); fs.rmdirSync(file);
    } else fs.unlinkSync(file);
}
function make(name) {
    const root = path.join(temp, name, 'nested', 'service');
    const logs = [];
    const d = api.create({ root: root, wireguardInstalled: false, backend: () => Promise.resolve([]),
        stopOtherPlayer: async socket => {
            assert.strictEqual(socket, '/run/jap-ridetube-d/ctl.sock'); someip.calls.push({ op: 'handoff' });
        },
        player: { noSetuid: true, log: message => logs.push(message), someip: addonFile,
            srcGen: path.join(temp, 'no-srcgen'), catalog: path.join(temp, 'no-catalog'), etcDir: temp,
            oapRoot: path.join(temp, 'no-registry'), mainapps: [], toolRoot: temp,
            sock: path.join(temp, name + '.sock'), remoteSock: path.join(temp, name + '-remote.sock'),
            nft: ['/bin/true'], someipRetryMs: 20, audioRetryMs: 1, availWaitMs: 1 }
    });
    d.events = []; d.logs = logs;
    const emit = d.emit.bind(d); d.emit = event => { d.events.push(event); emit(event); };
    daemons.push(d); return d;
}
function cached(d) {
    const id = 'AUDIO000001', dir = path.join(d.opts.cacheDir, id);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, 0o711);
    ['audio.m4a', 'index.bin', 'video.h264'].forEach(name => fs.writeFileSync(path.join(dir, name), 'fixture'));
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ title: 'Audio fixture', duration_s: 60, height:360 }));
    return { id: id, file: path.join(dir, 'audio.m4a') };
}
function ops() { return someip.calls.map(c => c.op); }
function child(command, input) {
    return new Promise((resolve, reject) => {
        // Regular file descriptors also work in host sandboxes that deny Node 8's socket-stdio probing.
        const prefix = path.join(temp, 'child-' + (++childIndex));
        fs.writeFileSync(prefix + '.in', input || '');
        const fds = [fs.openSync(prefix + '.in', 'r'), fs.openSync(prefix + '.out', 'w'), fs.openSync(prefix + '.err', 'w')];
        const proc = cp.spawn(command[0], command.slice(1), { stdio: fds });
        fds.forEach(fd => fs.closeSync(fd));
        const timer = setTimeout(() => { proc.kill('SIGKILL'); }, 5000);
        proc.on('error', error => { clearTimeout(timer); reject(error); });
        proc.on('close', code => {
            clearTimeout(timer);
            if (code !== 0) reject(new Error('helper exit ' + code + ': ' + fs.readFileSync(prefix + '.err', 'utf8')));
            else resolve(fs.readFileSync(prefix + '.out', 'utf8'));
        });
    });
}

(async () => {
    const unit = fs.readFileSync(path.join(__dirname, '../service/systemd/maga-vkvideo-d.service'), 'utf8');
    assert.strictEqual(unit.split('\n').filter(line => line.indexOf('ExecStart=') === 0)[0],
        'ExecStart=/usr/bin/node --max-http-header-size=65536 /var/opt/maga-vkvideo-d/current/daemon.js');
    const check = fs.readFileSync(path.join(__dirname, '../service/check.sh'), 'utf8');
    assert(check.indexOf('/usr/bin/node --max-http-header-size=65536 - "$here"') >= 0, 'install check executes the main runtime');
    assert(check.indexOf("require('/usr/lib/someip.node')") >= 0, 'install check loads the actual native addon');
    assert(!/jap-node22[^\n]+(?:daemon|player_core|account|buffering)\.js/.test(check));

    const d = make('main');
    assert.strictEqual(fs.statSync(d.opts.stateDir).mode & 0o777, 0o700);
    assert.strictEqual(fs.statSync(path.join(temp, 'main/nested/service/conf')).mode & 0o777, 0o711);
    d.snapshot(); assert(fs.existsSync(path.join(temp, 'main/nested/service/conf/library.json')));
    const reopened = api.create({ root: path.dirname(d.opts.stateDir), wireguardInstalled: false,
        player: { noSetuid: true, log: () => {} }, backend: () => Promise.resolve([]) });
    reopened.snapshot(); reopened.account.close(); // existing systemd-created state/conf must work under Node 8 too
    assert.strictEqual(d.opts.thumbCmd[0], '/var/opt/jap-node22/current/bin/node');
    assert.strictEqual(d.opts.someipGenCmd[0], process.execPath);
    assert.strictEqual(d.opts.fetchCmd[0], process.execPath);
    assert.strictEqual(d.rc.o.remoteCmd[0], process.execPath);
    const start = d.start(); starts.push(start); await start; await d.ready;
    assert.strictEqual(d.audioStartupError, null);
    assert.deepStrictEqual(someip.calls.filter(c => c.op === 'buildProxy').map(c => c.id), [0xB020, 0xB042]);
    ['playerState', 'currentItemTime', 'playbackErrorEvent'].forEach(name =>
        assert(someip.calls.some(c => c.op === 'subscribe' && c.name === name)));
    assert(!ops().some(op => ['handoff', 'getValue', 'connect', 'disconnect', 'playFile'].indexOf(op) >= 0),
        'idle startup never takes or sweeps RideTube audio');

    const media = cached(d); someip.calls = [];
    await d.startAudio(media.file, d.gen);
    await d.audio.metadataPending;
    assert.deepStrictEqual(ops().filter(op=>op!=='getValue'),['connect','playFile']);
    assert.deepStrictEqual(someip.calls.find(c=>c.op==='connect').args,{sourceID:1046,sinkID:1024});
    const playedPath=someip.calls.find(c=>c.op==='playFile').args.path;
    assert.strictEqual(path.dirname(playedPath),path.join(d.opts.cacheDir,'.native-vk'));
    assert.strictEqual(fs.statSync(playedPath).dev,fs.statSync(media.file).dev);
    assert.strictEqual(fs.statSync(playedPath).ino,fs.statSync(media.file).ino);
    assert.deepStrictEqual(await d.audio.currentTime(), { elapsed: 10000, total: 60000 });
    assert.deepStrictEqual(someip.calls[someip.calls.length - 1], { op: 'getValue', name: 'currentItemTime' },
        'read the actual BMW decoder clock instead of accepting a setTime reply');
    await d.audio.release();
    const methods=someip.calls.filter(c=>c.op!=='getValue').slice(-2);
    assert.strictEqual(methods[0].args.button,'STOP');
    assert.deepStrictEqual(methods[1],{op:'disconnect',args:{mainConnectionID:9}});
    const released = someip.calls.length; await d.audio.release(); assert.strictEqual(someip.calls.length, released);

    someip.calls = []; someip.playFailures = 1;
    await d.startAudio(media.file, d.gen);
    assert.strictEqual(ops().filter(op => op === 'connect').length, 2);
    assert.strictEqual(ops().filter(op => op === 'playFile').length, 2);
    const failedRouteRelease = someip.calls.findIndex(c => c.op === 'disconnect' && c.args.mainConnectionID === 9);
    assert(failedRouteRelease > ops().indexOf('playFile') && failedRouteRelease < ops().lastIndexOf('connect'),
        'failed playFile releases its route before retry');
    await d.audio.release();
    someip.connectError = 'E_NOT_POSSIBLE';
    await rejects(d.startAudio(media.file, d.gen), /audio connect: E_NOT_POSSIBLE/);
    someip.connectError = ''; someip.available = false; someip.calls = [];
    await rejects(d.startAudio(media.file, d.gen), /CommandControl not available/);
    assert(ops().indexOf('connect') < 0, 'unavailable car service is never replaced with fake success'); someip.available = true;

    someip.calls = []; someip.connectGate = new Promise(resolve => { releaseConnect = resolve; });
    const pending = d.startAudio(media.file, d.gen);
    await until(() => ops().indexOf('connect') >= 0);
    const stopping = d.stop('idle'); releaseConnect(); someip.connectGate = null;
    await pending; await stopping;
    assert.deepStrictEqual(ops().filter(op=>op!=='getValue'), ['connect','disconnect'], 'stop waits for in-flight connect/play and releases it');
    assert.strictEqual(d.audio.connId, null);

    // Execute the inherited helper entrypoints with this exact Node runtime, not --check.
    const generated = path.join(d.opts.stateDir, 'generated-fixture.json');
    await child(d.opts.someipGenCmd.concat([d.opts.catalog, generated, d.opts.oapgen, '[]']));
    assert(JSON.parse(fs.readFileSync(generated, 'utf8')).error, 'missing firmware catalog is reported by the real generator child');
    const fetched = JSON.parse(await child(d.opts.fetchCmd, '{invalid fixture JSON'));
    assert.strictEqual(fetched.error, 'bad request', 'the real fetch helper reads stdin and reports input errors');
    await until(() => d.server.listening || d.logs.some(message => /^ctl server:/.test(message)));
    if (d.server.listening) {
        await new Promise((resolve, reject) => {
            const socket = net.createConnection(d.opts.sock); let text = '';
            socket.setTimeout(2000, () => socket.destroy(new Error('ctl fixture timed out')));
            socket.on('error', reject); socket.on('connect', () => socket.write('{"cmd":"hello"}\n'));
            socket.on('data', part => {
                text += part;
                if (text.indexOf('"ev":"hello"') >= 0) { socket.destroy(); resolve(); }
            });
        });
    } else {
        assert(d.logs.some(message => /^ctl server:.*EPERM/.test(message)), 'unexpected ctl socket failure');
        console.log('NOTE: host sandbox denies ctl socket bind (EPERM); socket protocol probe skipped');
    }
    await until(() => !d.client); await d.close();

    // Both a native load failure and an actual proxy init rejection must reach the play error.
    const failed = make('failed'); failed.opts.someip = badAddon;
    const failedStart = failed.start(); starts.push(failedStart);
    await until(() => !!failed.audioStartupError);
    const failedMedia = cached(failed);
    await failed.play(failedMedia.id, '1280x720', false);
    let message = failed.events.filter(e => e.ev === 'error').slice(-1)[0].msg;
    assert(message.indexOf(nativeLoadError.message.split(badAddon).join('[path]')) >= 0, 'retain the actual native loader reason with its private path redacted');
    assert(message.indexOf(badAddon)<0,'persistent diagnostic message must not expose a local loader path');
    assert(message.indexOf('Node ' + process.version + ' (ABI ' + process.versions.modules + ')') >= 0);
    assert(!/audio service timed out/.test(message));
    failed.opts.someip = addonFile; someip.initFailure = 'MediaPlayer.init fixture rejection';
    await until(() => /MediaPlayer.init fixture rejection/.test(failed.audioStartupError || ''));
    await failed.play(failedMedia.id, '1280x720', false);
    message = failed.events.filter(e => e.ev === 'error').slice(-1)[0].msg;
    assert(message.indexOf('MediaPlayer.init fixture rejection') >= 0, 'do not hide a failing MGU call');
    someip.initFailure = ''; await failedStart; await failed.ready;
    assert.strictEqual(failed.audioStartupError, null, 'readiness can recover after boot failure');
    failed.spawnYtdec = () => {}; // decoder hardware is outside this audio test
    await failed.play(failedMedia.id, '1280x720', false);
    assert.strictEqual(failed.state, 'playing'); await failed.stop('idle');
    console.log('PASS: actual ' + process.version + ' ABI ' + process.versions.modules +
        ' create/start/ready/startAudio, native command, helper execution, source handoff, STOP/disconnect, retry/cancellation and real startup errors (fake SOME/IP; no car hardware)');
})().then(cleanup, error => { console.error(error.stack || error); process.exitCode = 1; return cleanup(); });

async function cleanup() {
    someip.initFailure = ''; someip.connectError = ''; someip.available = true;
    if (releaseConnect) releaseConnect();
    daemons.forEach(d => { d.opts.someip = addonFile; });
    await Promise.all(starts.map(p => p.catch(() => {})));
    for (const d of daemons) await d.close();
    remove(temp);
}
