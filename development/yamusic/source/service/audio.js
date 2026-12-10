'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// BMW Audio extracted from JustAnotherPU/RideTube d59e4c3 and VK Ride 0.4.1.
const fs=require('fs'),path=require('path'),cp=require('child_process');
const MediaButtons=require('./media_buttons').MediaButtons;
const durationTolerance=require('./audio_position').durationTolerance;
const SOURCE_ID=1046,SINK_ID=1024;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function readJson(p){try{return JSON.parse(fs.readFileSync(p,'utf8'));}catch(e){return null;}}
function lines(p){try{return fs.readFileSync(p,'utf8').split('\n');}catch(e){return [];}}
function mkdirp(p){if(!fs.existsSync(p)){mkdirp(path.dirname(p));fs.mkdirSync(p,0o755);}}
function withTimeout(p,ms,what){return new Promise((resolve,reject)=>{const t=setTimeout(()=>reject(new Error(what+' timed out')),ms);p.then(v=>{clearTimeout(t);resolve(v);},e=>{clearTimeout(t);reject(e);});});}
function metadataLine(v){return String(v && (v.title || v.name) || '');}
// A button notifier runs on the native binding's callback stack. Reentering
// getValue there can deadlock the Node 8 thread. Start every operation on a new
// turn, one at a time across both proxies (the same contract as the OAP SDK).
function nativeQueue() {
    let tail = Promise.resolve();
    return function schedule(fn) {
        const result = tail.then(() => new Promise((resolve, reject) => setImmediate(() => {
            try { resolve(fn()); } catch (e) { reject(e); }
        })));
        tail = result.catch(() => {});
        return result;
    };
}
async function openProxy(binding, desc, instance, schedule) {
    const raw = await schedule(() => binding.buildProxy(desc, instance));
    await schedule(() => raw.init());
    const proxy = {};
    function invoke(name,args,current,dispatch){
        return schedule(() => {
            if(current && !current())return;
            const timeout = Number(args[args.length-1]) || 3000;
            if(dispatch)dispatch();
            return withTimeout(Promise.resolve(raw[name](...args)),timeout+500,name);
        });
    }
    ['subscribe', 'subscribeToAvailability', 'shutdown', 'isAvailable', 'getValue', 'setValue', 'callMethod'].forEach(name => {
        if (typeof raw[name] === 'function') proxy[name] = (...args) => invoke(name,args);
    });
    proxy.callWhen=(name,args,timeout,current)=>invoke('callMethod',[name,args,timeout],current);
    proxy.setWhen=(name,value,timeout,current)=>invoke('setValue',[name,value,timeout],current);
    proxy.playFile=(file,current,dispatch)=>invoke('callMethod',['playFile',{path:file,languageCode:7695972},5000],current,dispatch);
    return proxy;
}
function unwrap(value) {
    while (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 1) value = value[Object.keys(value)[0]];
    return value;
}
function stateName(value, schema) {
    const v = unwrap(value);
    if (typeof v !== 'number') return v;
    while (schema && schema.t === 'Struct' && schema.e.length === 1) schema = schema.e[0];
    return schema && schema.t === 'Enum' ? Object.keys(schema.e).find(k => schema.e[k] === v) : undefined;
}
const IFACES = [
    { key: 'CommandControl', id: 'org.genivi.am.commandinterface.CommandControl', serviceId: 0xB020, inst: '1',
        proxy: { instances: '1', attributes: { listOfMainConnections: 'rs' }, methods: ['connect', 'disconnect'] },
        uses: { methods: ['connect', 'disconnect'], fields: ['listOfMainConnections'], events: [] } },
    { key: 'MediaPlayer', id: 'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer', serviceId: 0xB042, inst: 'OapGenericMedia', proxy: '*',
        uses: { methods: ['sendButtonEvent', 'playFile'], fields: ['playerState', 'currentItemTime'], events: ['playbackErrorEvent'] } }
];
// what a description lacks of our instance and of what this file calls, subscribes to or reads ([]: usable)
function lacking(d, i) {
    if (!d || typeof d !== 'object') return ['everything'];
    const out = d.instances && typeof d.instances[i.inst] === 'number' ? [] : ['instance ' + i.inst];
    Object.keys(i.uses).forEach((kind) => i.uses[kind].forEach((n) => { if (!(d[kind] && d[kind][n])) out.push(n); }));
    return out;
}
const usable = (d, i) => lacking(d, i).length === 0;
// Last resort, used only when MainApp's src-gen and the catalog both lack a service: our own minimal description of the
// two services as our P18_23w44 unit (MainApp 8.3.2) has them, limited to what this file uses (the enums it decodes in
// full, the button enum to the three it sends). Ids, versions or instances may differ on other firmware: then the
// service never answers, and Audio.why says the car does not offer it.
const seqEnum = (names) => ({ t: 'Enum', w: 1, e: names.split(' ').reduce((o, n, i) => { o[n] = i; return o; }, {}) });
const named = (n, t) => Object.assign({ n: n }, t);
const struct = function () { return { t: 'Struct', e: Array.prototype.slice.call(arguments) }; };
const u16 = (n) => ({ n: n, t: 'UInt16' }), u32 = (n) => ({ n: n, t: 'UInt32' });
function builtin(key) {
    const amError = () => named('amError', seqEnum('E_OK E_UNKNOWN E_OUT_OF_RANGE E_NOT_USED E_DATABASE_ERROR E_ALREADY_EXISTS E_NO_CHANGE E_NOT_POSSIBLE E_NON_EXISTENT E_ABORTED E_WRONG_FORMAT E_MAX'));
    const ent = () => struct(named('EntError', seqEnum('OK GENERAL_ERROR BAD_ARGUMENT NOT_SUPPORTED NOT_AVAILABLE DESTINATION_FULL NOT_BOOKMARKABLE NOT_ENOUGH_SIMILAR_MUSIC METADATA_PROVIDER_OUT_OF_DATE MAX_NUMBER_DOWNLOADS_REACHED')));
    const rel = (o) => Object.assign(o, { reliable: true });
    if (key === 'CommandControl') {
        return { name: 'CommandControl', serviceId: 0xB020, version: { major: 1, minor: 1 }, instances: { 1: 1 },
            methods: {
                connect: { id: 1, schema: struct(u16('sourceID'), u16('sinkID')), retSchema: struct(u16('mainConnectionID'), amError()) },
                disconnect: { id: 2, schema: struct(u16('mainConnectionID')), retSchema: struct(amError()) }
            },
            fields: { listOfMainConnections: { schema: { n: 'am_MainConnection_L', t: 'ArrayD', nl: 0, xl: 100,
                e: struct(u16('mainConnectionID'), u16('sourceID'), u16('sinkID'), { n: 'delay', t: 'Int16' },
                    named('connectionState', seqEnum('CS_UNKNOWN CS_CONNECTING CS_CONNECTED CS_DISCONNECTING CS_DISCONNECTED CS_SUSPENDED CS_MAX'))) },
            getter: { id: 22 }, event: { id: 32769, groups: [1] } } },
            events: {},
            eventGroups: { fields: { 32769: [1] }, events: {} } };
    }
    return { name: 'MediaPlayer', serviceId: 0xB042, version: { major: 2, minor: 0 }, instances: { OapGenericMedia: 40 },
        methods: {
            sendButtonEvent: rel({ id: 257, schema: struct(named('button', { t: 'Enum', w: 1, e: { PLAY: 0, PAUSE: 1, STOP: 2 } }), named('action', seqEnum('PRESS RELEASE'))), retSchema: ent() }),
            playFile: rel({ id: 258, schema: struct({ n: 'path', t: 'Utf16D', bo: true }, u32('languageCode')), retSchema: ent() }),
            setTime: rel({ id: 264, schema: struct(u32('newTimeElapsed')), retSchema: ent() })
        },
        fields: {
            playerState: { schema: seqEnum('PLAYER_STATE_UNKNOWN PLAYER_STATE_PLAY PLAYER_STATE_STOP PLAYER_STATE_PAUSE PLAYER_STATE_FAST_FORWARD PLAYER_STATE_FAST_BACKWARD'),
                getter: rel({ id: 1 }), event: rel({ id: 32769, groups: [1] }) },
            currentItemTime: { schema: struct(u32('elapsed'), u32('total')), getter: rel({ id: 15 }), event: rel({ id: 32783, groups: [1] }) }
        },
        events: { playbackErrorEvent: rel({ id: 33025, groups: [101],
            schema: struct(named('event', seqEnum('NO_ERROR ITEM_UNPLAYABLE ITEM_CORRUPTED ITEM_CHANGE_DELAYED ITEM_NO_DATA NO_NETWORK DRM PLAYLIST_EMPTY ITEM_BUFFER_UNDERRUN'))) }) },
        eventGroups: { fields: { 32769: [1], 32783: [1] }, events: { 33025: [101] } } };
}
// os-release's VERSION ("P18_23w44.2-1-3"), for the line saying this car's software lacks the services
function osVersion(etcDir) {
    const m = /^VERSION="?([\w.-]{1,40})"?\s*$/m.exec(String(lines(path.join(etcDir, 'os-release')).join('\n')));
    return m ? m[1] : 'unknown';
}
// "v8.3.2-pr-847.1" (the v: a four-part version would read as an IP address to redactLog and health.clean)
function mainappVersion(srcGen) {
    const dir = path.dirname(srcGen);
    const v = (readJson(path.join(dir, 'package.json')) || {}).version || (readJson(path.join(dir, 'manifest.json')) || {}).version;
    return typeof v === 'string' && /^[\w.+-]{1,40}$/.test(v) ? 'v' + v : 'unknown';
}
const hex = (n) => (typeof n === 'number' ? '0x' + n.toString(16).toUpperCase() : '?');
const ver = (v) => (v && v.major !== undefined ? 'v' + v.major + '.' + v.minor : 'v?');
const instText = (m) => (m && typeof m === 'object' ? Object.keys(m).map((k) => k + '=' + m[k]).join(' ') : 'none');
// ytd.js --someip-gen <catalog> <out.json> <oapgen.js> <keys JSON> (root, OAP_APPMGMT: the generator's bundle): what the
// catalog says of the two services (names and ids only) and, for the keys asked, their descriptions -> out.json
function someipGen(catalog, out, oapgen, keys) {
    const r = { info: {}, descs: {} };
    try {
        const db = JSON.parse(fs.readFileSync(catalog, 'utf8'));
        const ifs = db.interfaces || {};
        r.db = String(db.version);
        IFACES.forEach((i) => {
            const name = Object.keys(ifs).filter((n) => ifs[n] && ifs[n].serviceId === i.serviceId)[0];
            if (!name) return;
            r.info[i.key] = { name: name, serviceId: i.serviceId, version: ifs[name].version, instances: (db.instanceIDs || {})[name] || null };
            if (keys.indexOf(i.key) < 0) return;
            let proxy = i.proxy;
            if (i.key === 'MediaPlayer') {
                const service = ifs[name], fields = service.fields || {};
                const attributes = {}, broadcasts = ['playbackErrorEvent'];
                ['playerState','currentItemTime','currentItemMetadata','currentItemPath','configureButtonEventForwarding'].forEach(f => {
                    const d = fields[f]; if (!d) return;
                    let flags = d.getter && d.getter.id ? 'r' : '';
                    if (f === 'configureButtonEventForwarding' && d.setter && d.setter.id) flags += 'w';
                    if (['currentItemPath','configureButtonEventForwarding'].indexOf(f)<0 && d.notifier && d.notifier.id) flags += 's';
                    if (flags) attributes[f] = flags;
                });
                if (service.events && service.events.buttonEventForward) broadcasts.push('buttonEventForward');
                proxy = {instances:i.inst, attributes, broadcasts, methods:['playFile','sendButtonEvent']};
                if (service.methods && service.methods.setTime) proxy.methods.push('setTime');
            }
            // An optional interface or field on one service cannot invalidate the other service.
            try { r.descs[i.key] = require(oapgen).load('IFConfigGenerator').generate(db, {proxies:{[name]:proxy}})[name]; }
            catch (e) { r.error = i.key + ': ' + String(e.message || e).slice(0,160); }
        });
    } catch (e) { r.error = String(e && e.message || e).slice(0, 200); }
    fs.writeFileSync(out, JSON.stringify(r), { mode: 0o600 });
}

function Audio(opts, handlers) {
    this.opts = opts;
    this.h = handlers; // {time(v), state(v), error(v)}
    this.cc = null;
    this.mp = null;
    this.connId = null;
    this.descP = null;     // the descriptions, found once (descriptions)
    this.from = null;      // {CommandControl, MediaPlayer}: 'MainApp' | 'catalog' | 'built-in'
    this.diag = [];        // what the report says of the services: the lines logged once
    this.unsupported = null; // the line saying this car lacks the services (why), while it does
    this.mediaButtons=null;this.buttonSetup=null;
    this.schedule = nativeQueue();
    this.ownedFiles = new Set();
    this.unconfirmedDurations = new Map();
}
// -> {CommandControl, MediaPlayer}: each from the first source that has it; once a daemon, never rejects
Audio.prototype.descriptions = function () {
    if (!this.descP) this.descP = this.resolve();
    return this.descP;
};
Audio.prototype.resolve = async function () {
    const o = this.opts, out = {}, from = {};
    const missing = IFACES.filter((i) => {
        const d = readJson(path.join(o.srcGen, i.id.replace(/\./g, '_') + '.json'));
        if (!usable(d, i)) return true;
        out[i.key] = d;
        from[i.key] = 'MainApp';
        return false;
    });
    const hasCatalog = fs.existsSync(o.catalog);
    const requested=missing.map(i=>i.key);
    // MainApp may carry only the playback subset. Generate a complete
    // MediaPlayer descriptor when its optional button API was left out.
    const upgradeButtons=out.MediaPlayer && !MediaButtons.supports(out.MediaPlayer);
    if(upgradeButtons && requested.indexOf('MediaPlayer')<0)requested.push('MediaPlayer');
    const cat = requested.length && hasCatalog ? await this.fromCatalog(requested) : null;
    missing.forEach((i) => {
        const d = cat && cat.descs && cat.descs[i.key];
        if (usable(d, i)) { out[i.key] = d; from[i.key] = 'catalog'; } else { out[i.key] = builtin(i.key); from[i.key] = 'built-in'; }
    });
    if(upgradeButtons && cat && cat.descs && usable(cat.descs.MediaPlayer,IFACES[1]) && (MediaButtons.supports(cat.descs.MediaPlayer)||MediaButtons.observes(cat.descs.MediaPlayer))){
        out.MediaPlayer=cat.descs.MediaPlayer;from.MediaPlayer='catalog';
    }
    this.from = from;
    const diag = IFACES.map((i) => 'someip: ' + i.key + ' from ' + from[i.key]);
    diag.push('someip: MainApp ' + mainappVersion(o.srcGen) + ', catalog ' + (!hasCatalog ? 'missing' : !cat ? 'present, not needed'
        : (cat.db ? 'db v' + cat.db : 'not read') + (cat.error ? ', ' + cat.error : '')));
    if (cat && cat.info) {
        IFACES.forEach((i) => {
            const x = cat.info[i.key];
            diag.push('someip: catalog ' + i.key + ' ' + (!x ? 'none with service id ' + hex(i.serviceId) : (x.name === i.id ? '' : 'named ' + x.name + ' ') + hex(x.serviceId) +
                ' ' + ver(x.version) + ' instances ' + instText(x.instances)));
        });
    }
    // what goes to buildProxy, whatever its source (a src-gen file is used unchecked, as before)
    IFACES.forEach((i) => {
        const d = out[i.key] || {}, miss = lacking(d, i);
        diag.push('someip: in use ' + i.key + ' ' + hex(d.serviceId) + ' ' + ver(d.version) + ' ' + i.inst + '=' +
            (d.instances && d.instances[i.inst] !== undefined ? d.instances[i.inst] : 'none') + (miss.length ? ', lacks ' + miss.join(' ') : ''));
    });
    this.diag = diag;
    diag.forEach((l) => o.log(l));
    return out;
};
// the catalog route (child: ytd.js --someip-gen), into the root-only state folder, made again at each start (a firmware
// update changes the catalog) -> its out.json, or {error}
Audio.prototype.fromCatalog = function (keys) {
    const o = this.opts, f = path.join(o.stateDir, 'someip.json');
    return new Promise((resolve) => {
        try {
            if (!fs.existsSync(o.stateDir)) { mkdirp(path.dirname(o.stateDir)); fs.mkdirSync(o.stateDir, 0o700); }
            try { fs.unlinkSync(f); } catch (e) { /* none yet */ }
        } catch (e) { return resolve({ error: 'state dir: ' + e.message }); }
        return cp.execFile(o.someipGenCmd[0], o.someipGenCmd.slice(1).concat([o.catalog, f, o.oapgen, JSON.stringify(keys)]),
            { timeout: 60000, cwd: '/', env: { OAP_APPMGMT: o.appMgmt }, maxBuffer: 64 << 10 }, (e, stdout, stderr) => {
                const r = readJson(f);
                if (r) return resolve(r);
                const last = String(stderr || '').trim().split('\n').pop();
                return resolve({ error: e && e.killed ? 'generator: no answer in 60 s' : 'generator: ' + (last || (e && e.message) || 'no result').slice(0, 200) });
            });
    });
};
// a failed start -> the reason logged: with a built-in description, the car most likely lacks the service
Audio.prototype.why = function (e) {
    if (e.audioLoad) { this.unsupported = null; return e.message; }
    const f = this.from || {};
    const guess = IFACES.some((i) => f[i.key] === 'built-in');
    this.unsupported = guess ? 'This car\'s software (' + osVersion(this.opts.etcDir) + ') does not offer the audio connection RideTube uses' : null;
    return this.unsupported ? this.unsupported + ' (' + e.message + ')' : e.message;
};
// "CommandControl from catalog, MediaPlayer from MainApp; MainApp v8.3.2-pr-847.1" (the health check's audio row), '' before
Audio.prototype.sources = function () {
    if (!this.from) return '';
    return IFACES.map((i) => i.key + ' from ' + this.from[i.key]).join(', ') + '; MainApp ' + mainappVersion(this.opts.srcGen);
};
Audio.prototype.init = async function () {
    if (this.cc && this.mp) return;
    let someip;
    try { someip = typeof this.opts.someip === 'string' ? require(this.opts.someip) : this.opts.someip; }
    catch (e) {
        throw Object.assign(new Error('SOME/IP addon ' + this.opts.someip + ' failed to load with Node ' + process.version +
            ' (ABI ' + process.versions.modules + '): ' + e.message), { audioLoad: true, code: e.code });
    }
    const d = await this.descriptions();
    const cc = await openProxy(someip, d.CommandControl, IFACES[0].inst, this.schedule);
    const mp = await openProxy(someip, d.MediaPlayer, IFACES[1].inst, this.schedule);
    const h = this.h;
    const safe = (fn) => (v) => { try { fn(v); } catch (e) { this.opts.log('someip handler: ' + (e && e.stack || e)); } };
    this.stateSchema = d.MediaPlayer.fields.playerState.schema;
    const subscribe = (name, fn) => mp.subscribe({name, onReceive:safe(fn)}).catch(e => this.opts.log('MediaPlayer ' + name + ': ' + e));
    await subscribe('playerState', v => h.state(stateName(v, this.stateSchema)));
    await subscribe('currentItemTime', v => h.time(unwrap(v)));
    await subscribe('playbackErrorEvent', v => h.error(stateName(v, d.MediaPlayer.events.playbackErrorEvent.schema)));
    if (d.MediaPlayer.fields.currentItemMetadata) await subscribe('currentItemMetadata', v => this.opts.log('player metadata: ' + metadataLine(v)));
    this.hasPath = !!(d.MediaPlayer.fields.currentItemPath && d.MediaPlayer.fields.currentItemPath.getter && d.MediaPlayer.fields.currentItemPath.getter.id);
    this.cc = cc;
    this.mp = mp;
    this.mediaButtons=new MediaButtons(mp,d.MediaPlayer,command=>{if(h.control)h.control(command);},this.opts.log);
    await this.mediaButtons.attach();
};
Audio.prototype.enableButtons = async function (current) {
    if(!this.mediaButtons)return Promise.resolve();
    const id=this.connId;
    if (!this.mediaButtons.supported || !current()) return;
    const active=()=>this.connId===id && current();
    const enable=()=>this.mediaButtons.enable(active,()=>this.route(id));
    this.buttonSetup=(this.buttonSetup || Promise.resolve()).then(enable,enable);
    return this.buttonSetup;
};
Audio.prototype.waitAvailable = async function (current) {
    current = current || (() => true);
    const end = Date.now() + this.opts.availWaitMs;
    while (current() && !(await this.cc.isAvailable())) {
        if (Date.now() > end) throw new Error('CommandControl not available');
        await sleep(100);
    }
};
// At start: a connection from our source left by a killed daemon would hold the sink.
Audio.prototype.dropLeftovers = async function (current) {
    current = current || (() => true);
    await this.waitAvailable(current);
    if (!current()) return 0;
    const list = unwrap(await this.cc.getValue('listOfMainConnections', 2500));
    if (!current()) return 0;
    const ours = (Array.isArray(list) ? list : []).filter((c) => c && c.sourceID === SOURCE_ID && c.sinkID === SINK_ID);
    for (const c of ours) {
        if (!current()) return 0;
        const r = await this.cc.callMethod('disconnect', { mainConnectionID: c.mainConnectionID }, 5000).catch((e) => String(e));
        this.opts.log('leftover connection ' + c.mainConnectionID + ' disconnect ' + JSON.stringify(r));
    }
    return ours.length;
};
// release() waits for a play in flight, so a stop during connect/playFile still finds connId
Audio.prototype.play = function (file, current, media, dispatch) {
    const p = this.playNow(file, current || (() => true), media, dispatch);
    this.pending = p.catch(() => {});
    return p;
};
Audio.prototype.playNow = async function (file, current, media, dispatch) {
    await this.init();
    if (!current()) return;
    await this.waitAvailable(current);
    if (!current()) return;
    const r = await this.cc.callMethod('connect', { sourceID: SOURCE_ID, sinkID: SINK_ID }, 5000);
    this.opts.log('connect ' + JSON.stringify(r));
    if (!r || (r.amError !== 'E_OK' && r.amError !== 'E_ALREADY_EXISTS')) throw new Error('audio connect: ' + (r && r.amError));
    this.connId = r.mainConnectionID;
    if (this.connId === undefined || this.connId === null) this.connId = -1;
    // E_ALREADY_EXISTS can omit the connection id. Resolve it only during
    // this explicit connect, never adopt another connection on a wheel press.
    if(this.connId===-1 || this.connId===0){
        try{
            const list=unwrap(await this.cc.getValue('listOfMainConnections', 2500));
            if(!current())return;
            const matches=Array.isArray(list)?list.filter(c=>c&&c.sourceID===SOURCE_ID&&c.sinkID===SINK_ID&&Number.isInteger(c.mainConnectionID)):[];
            if(matches.length===1){this.connId=matches[0].mainConnectionID;this.opts.log('audio connection id resolved: '+this.connId);}
        }catch(error){this.opts.log('audio connect id could not be resolved');}
    }
    if (!current()) return;
    const p = await this.mp.playFile(file,current,dispatch);
    if(!p && !current())return;
    this.opts.log('playFile ' + JSON.stringify(p));
    if (!p || p.EntError !== 'OK') throw new Error('playFile: ' + (p && p.EntError));
    this.file = file;
    this.ownedFiles.add(file);
    this.unconfirmedDurations.set(file,media && media.durationMs);
    this.pathKnown = false;
};
Audio.prototype.currentPath = async function () {
    let value = await this.mp.getValue('currentItemPath', 2000);
    // Native replies are either a scalar path or an array of {id, name}.
    // Only an empty scalar/array proves an empty path. null means unknown.
    if (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 1) {
        if (Object.prototype.hasOwnProperty.call(value, 'currentItemPath')) value = value.currentItemPath;
        else if (Object.prototype.hasOwnProperty.call(value, 'path')) value = value.path;
    }
    if (Array.isArray(value)) {
        if (!value.length) return '';
        if (value.length !== 1 || !value[0] || typeof value[0].name !== 'string' || !value[0].name) return null;
        value = value[0].name;
    }
    if (typeof value !== 'string' || /[\x00-\x1f]/.test(value)) return null;
    if (value.indexOf('file://') === 0) return value.slice(7) || null;
    return value;
};
Audio.prototype.identifyFile = async function (checkedPath) {
    if (!checkedPath && this.hasPath && !this.pathKnown) {
        try { this.pathKnown = (await this.currentPath()) === this.file; } catch (e) { /* optional getter */ }
    }
    this.ownedFiles.clear(); this.ownedFiles.add(this.file);
    this.unconfirmedDurations.clear();
};
// Snapshot the decoder on our retained connection. playFile switches the file
// directly, including on units where sendButtonEvent(STOP) never reads back STOP.
Audio.prototype.replay = function (file, current, media, dispatch) {
    const result = this.replaceFile(file, current, media, dispatch);
    this.pending = result.catch(() => {});
    return result;
};
Audio.prototype.replaceFile = async function (file, current, media, dispatch) {
    const id = this.connId;
    const ownedPath = async () => {
        if (!this.pathKnown && !this.hasPath) return null;
        let p;
        try { p=await this.currentPath(); }
        catch(e){if(this.pathKnown)throw e;return null;}
        if(!current())return null;
        if(p===null)throw new Error('Штатный плеер не подтвердил текущий файл.');
        if(p==='' && !this.pathKnown)return null;
        this.pathKnown=true;
        if (!this.ownedFiles.has(p)) throw new Error('Штатный плеер уже воспроизводит другой файл.');
        return p;
    };
    const readClock = () => this.currentTime().catch(e=>{this.opts.log('audio replacement: previous clock '+e.message);return null;});
    const tolerance = media && durationTolerance(media);
    const before={path:await ownedPath(),clock:null,state:null};
    if(!current())return;
    before.pendingPath = this.unconfirmedDurations.has(file);
    before.pendingDuration = Array.from(this.unconfirmedDurations.values()).some(d =>
        !media || !Number.isFinite(d) || Math.abs(d - media.durationMs) <= 2 * tolerance);
    if(!media || !before.path || before.path===file || before.pendingPath){
        before.clock=await readClock();
        if (!current()) return;
        const distinctTotal=media && before.clock && Number.isFinite(before.clock.total) && before.clock.total>0 &&
            Math.abs(before.clock.total-media.durationMs)>2*tolerance;
        if(!distinctTotal && !before.pendingDuration){
            before.state=await this.currentState().catch(e=>{this.opts.log('audio replacement: previous state '+e.message);return null;});
            // Only an ambiguous, young clock needs a baseline for a provable reset.
            if(before.state==='PLAYER_STATE_PLAY' && media && !media.nativeSeek && before.clock && before.clock.total>0){
                const deadline=Date.now()+2150;
                while(current() && before.clock && before.clock.elapsed>=0 && before.clock.elapsed<2000 && Date.now()<deadline){
                    const oldElapsed=before.clock.elapsed;
                    await sleep(75);
                    if(!current())return;
                    before.clock=await readClock();
                    if(!before.clock || Math.abs(before.clock.total-media.durationMs)>2*tolerance)break;
                    const quantum=before.clock.elapsed-oldElapsed;
                    if(quantum>0 && before.clock.elapsed>tolerance+Math.max(quantum,tolerance))break;
                }
            }
        }
        if(!current())return;
        if(this.pathKnown)before.path=await ownedPath();
    }
    if(!current())return;
    if (!await this.route(id)) throw new Error('Штатный аудиоканал ЯDrive уже недоступен.');
    if (!current() || this.connId !== id) return;
    const r = await this.mp.playFile(file,current,dispatch);
    if(!r && !current())return;
    if (!r || r.EntError !== 'OK') throw new Error('playFile: ' + (r && r.EntError));
    this.file = file;
    this.ownedFiles.add(file);
    this.unconfirmedDurations.set(file, media && media.durationMs);
    return before;
};
Audio.prototype.button = function (b) {
    if (!this.mp) return Promise.resolve();
    return this.mp.callMethod('sendButtonEvent', { button: b, action: 'PRESS' }, 3000)
        .catch((e) => this.opts.log(b + ' failed: ' + e));
};
// setTime(0) is ignored by the car's player (seen on the car: back to the start, the sound plays on where it was and
// the picture follows it back a second later), so the start is asked as 1 ms
Audio.prototype.seek = function (ms) {
    if (!this.mp) return Promise.resolve();
    return this.mp.callMethod('setTime', { newTimeElapsed: Math.max(1, Math.round(ms)) }, 3000).catch((e) => this.opts.log('setTime failed: ' + e));
};
// Read the actual decoder position; event notifications can still be queued
// from the previous file when a new one has just been opened.
Audio.prototype.currentTime = async function () {
    if (!this.mp) throw new Error('MediaPlayer is not connected');
    return unwrap(await this.mp.getValue('currentItemTime', 2000));
};
Audio.prototype.currentState = async function () {
    if (!this.mp) throw new Error('MediaPlayer is not connected');
    return stateName(await this.mp.getValue('playerState', 2000), this.stateSchema);
};
Audio.prototype.connection = async function (id) {
    if (!Number.isInteger(id) || id < 0 || this.connId !== id || !this.cc) return false;
    try {
        const list=unwrap(await this.cc.getValue('listOfMainConnections', 2500));
        if(this.connId!==id || !Array.isArray(list)){this.opts.log('media controls: connection list unavailable or changed');return false;}
        const route=list.find(c=>c && c.mainConnectionID===id && c.sourceID===SOURCE_ID && c.sinkID===SINK_ID);
        if(!route)this.opts.log('media controls: no matching connection '+id);
        return route;
    } catch(error) {this.opts.log('media controls: ownership read failed: '+error.message);return false;}
};
function connected(c) { return c && (c.connectionState==='CS_CONNECTED' || c.connectionState===2); }
Audio.prototype.route = async function (id) {
    const route = await this.connection(id);
    if (route && !connected(route)) this.opts.log('media controls: connection '+id+' state='+route.connectionState);
    return !!connected(route);
};
Audio.prototype.ownsConnection = async function () {
    const id = this.connId;
    if (!await this.route(id)) return false;
    try {
        if (this.pathKnown && await this.currentPath() !== this.file) { this.opts.log('media controls: file changed'); return false; }
        const playing = await this.currentState() === 'PLAYER_STATE_PLAY' && this.connId === id;
        if (!playing) this.opts.log('media controls: native player is not playing our connection');
        return playing;
    } catch (error) { this.opts.log('media controls: player read failed: ' + error.message); return false; }
};
// Every exit path ends here. Safe to call twice.
Audio.prototype.release = async function () {
    if (this.pending) await this.pending;
    if (this.buttonSetup) await this.buttonSetup.catch(()=>{});
    if (this.connId === null) return;
    const id = this.connId;
    const buttons = this.mediaButtons;
    try {
        const route = await this.connection(id);
        if (!route) { if (buttons) buttons.abandon(); return; }
        const foreignFile = async (stoppedHere) => {
            if (!this.pathKnown) return false;
            const current = await this.currentPath();
            return !(stoppedHere && !current) && !this.ownedFiles.has(current);
        };
        if (await foreignFile()) {
            if (buttons) buttons.abandon();
            this.opts.log('audio release: file changed, leaving shared player alone');
            return;
        }
        // An old configuration may forward STOP. Stop before restoring it.
        let stoppedHere = false;
        if (this.file && connected(route) && await this.route(id)) {
            const ack = await this.button('STOP');
            stoppedHere = !!ack && ack.EntError === 'OK';
        }
        const owns = async () => !!await this.connection(id) && !await foreignFile(stoppedHere);
        if (buttons) await buttons.restore(owns);
        if (await owns()) this.opts.log('disconnect ' + JSON.stringify(await this.cc.callMethod('disconnect', {mainConnectionID:id}, 5000)));
    } catch (error) {
        if (buttons) buttons.abandon();
        this.opts.log('audio release: ' + error.message);
    } finally {
        if (this.connId === id) { this.connId = null; this.pathKnown = false; this.file = null; this.ownedFiles.clear(); this.unconfirmedDurations.clear(); }
    }
};


module.exports={Audio:Audio,unwrap,stateName,withTimeout:withTimeout,nativeQueue:nativeQueue,openProxy:openProxy};
if(require.main===module && process.argv[2]==='--someip-gen')someipGen(process.argv[3],process.argv[4],process.argv[5],JSON.parse(process.argv[6]));
