'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// VK provider and local library around RideTube's unchanged media state machine.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');
const core = require('./player_core');
const VERSION = '1.2.0';
const WIREGUARD = 'socks5h://127.0.0.2:1065';
const CACHE_RESERVE = 512 * 1024 * 1024;
const KEY = /^[A-Za-z0-9_-]{11}$/;
const VKID = /^-?[1-9][0-9]{0,18}_[1-9][0-9]{0,18}$/;
const ROOT = '/var/opt/maga-vkvideo-d';
const PY = '/var/opt/mgu-python/current/bin/python3';

function read(file, fallback) {
    try {
        const st = fs.lstatSync(file);
        if (!st.isFile() || st.size > 2 * 1024 * 1024) return fallback;
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) { return fallback; }
}
function write(file, value, gid) {
    const temp = file + '.tmp.' + process.pid;
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
        fs.writeFileSync(fd, JSON.stringify(value));
        fs.fsyncSync(fd);
        if (typeof gid === 'number' && process.getuid() === 0) fs.fchownSync(fd, 0, gid);
        fs.fchmodSync(fd, typeof gid === 'number' ? 0o640 : 0o600);
    } finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
}
function key(vkId) {
    if (!VKID.test(String(vkId))) throw new Error('Invalid VK reference');
    return crypto.createHash('sha256').update('vk:' + vkId).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').slice(0, 11);
}

// Node 8 has no mkdirSync({recursive:true}); parents must also be traversable by MediaPlayer.
function mkdirp(folder, mode) {
    try { fs.mkdirSync(folder, mode); }
    catch (error) {
        if (error.code === 'ENOENT') {
            mkdirp(path.dirname(folder), 0o711);
            mkdirp(folder, mode);
        } else if (error.code !== 'EEXIST' || !fs.lstatSync(folder).isDirectory()) throw error;
    }
}

function create(options) {
    options = options || {};
    const root = options.root || ROOT;
    ['state', 'conf'].forEach(n => mkdirp(path.join(root, n), n === 'state' ? 0o700 : 0o711));
    const configFile = path.join(root, 'conf/config.json');
    const libraryFile = path.join(root, 'conf/library.json');
    let settings = read(configFile, { proxy: '', token: '' });
    if (settings.networkVersion !== 1) {
        const installed = typeof options.wireguardInstalled === 'boolean' ? options.wireguardInstalled :
            fs.existsSync('/var/opt/jap-wireproxy/current/wireproxy');
        if (!settings.proxy && installed) settings.proxy = WIREGUARD;
        settings.networkVersion = 1;
    }
    let library = read(libraryFile, {});
    Object.keys(library).forEach(id => {
        const item = library[id];
        if (item && item.is_live) item.playable = !item.upcoming;
    });
    const listsFile = path.join(root, 'state/lists.json');
    let lists = read(listsFile, { history: [], favorites: [] });
    if (!Array.isArray(lists.history) || !Array.isArray(lists.favorites)) lists = { history: [], favorites: [] };
    const d = new core.Daemon(Object.assign({
        stateDir: path.join(root, 'state'), cacheDir: path.join(root, 'cache'), logDir: path.join(root, 'log'),
        sock: '/run/maga-vkvideo-d/ctl.sock', accountFile: path.join(root, 'state/unused-account.json'),
        ytdec: path.join(__dirname, 'ytdec'),
        fetcher: [PY, '-I', path.join(__dirname, 'vfetch.py'), '--config', configFile, '--library', libraryFile],
        thumbCmd: ['/var/opt/jap-node22/current/bin/node', path.join(__dirname, 'thumb_worker.js'), configFile, libraryFile],
        remoteSock: '/run/maga-vkvideo-d/remote.sock', remotePort: 8472,
        remotePage: path.join(__dirname, 'remote.html'), remoteStrings: path.join(__dirname, 'remote-strings.json'),
        foregroundSkip: true, pinAudioHead: true, retireNativeAudio: true, closeBorrowedOwned: true, spare: false, sponsorBlock: null, skip: [], fetchRetryMs: [2000],
        reportUrl: '', ytRequest: () => Promise.reject(new Error('Legacy provider disabled'))
    }, options.player || {}));
    d.videoOn = false;
    if(d.diagnostics)d.diagnostics.externalCommands=true;
    // Startup must never sweep another application's live connection to source 1046.
    // Obtain the common player only when the user actually starts a VK video.
    d.audio.dropLeftovers = async function () { return 0; };
    const snapshot = () => {
        const gid = d.opts.noSetuid ? undefined : d.uid();
        write(configFile, settings, gid);
        write(libraryFile, library, gid);
    };
    let activeRequests = 0;
    d.backend = options.backend || function (method, data, suppliedSettings) {
        return new Promise((resolve, reject) => {
            if (activeRequests >= 6) { reject(new Error('Сервис занят. Повторите запрос.')); return; }
            activeRequests++;
            const requestSettings = Object.assign({}, suppliedSettings || settings);
            let child;
            try {
                snapshot();
                child = d.spawnFetchUid([options.python || PY, '-I', path.join(__dirname, 'backend.py')], [], true);
            } catch (e) { activeRequests--; reject(e); return; }
            let text = '', finished = false;
            const end = (error, result) => {
                if (finished) return;
                finished = true; activeRequests--; clearTimeout(timer);
                error ? reject(error) : resolve(result);
            };
            const timer = setTimeout(() => { child.kill('SIGKILL'); end(new Error('VK не ответил вовремя')); }, 60000);
            child.stdout.setEncoding('utf8');
            child.stdout.on('data', part => {
                text += part;
                if (Buffer.byteLength(text) > 2 * 1024 * 1024) { child.kill('SIGKILL'); end(new Error('Ответ VK слишком большой')); }
            });
            child.stderr.resume();
            child.on('error', error => end(error));
            child.on('close', () => {
                let reply;
                try { reply = JSON.parse(text); } catch (e) { end(new Error('Не удалось прочитать ответ VK')); return; }
                const error = reply.ok ? null : Object.assign(new Error(String(reply.error || 'Ошибка VK')), {vkCode:reply.code});
                // Reading a comment thread must leave the current player and account intact.
                if (method !== 'comments' && error && error.vkCode === 5 && requestSettings.token && d.account && d.account.invalidate)
                    Promise.resolve(d.account.invalidate(requestSettings.token)).catch(failure => {
                        if(d.diagnostics)d.diagnostics.report(failure && failure.message || failure,'auth',null,'warning');
                        d.log(failure && failure.message || failure);
                    });
                end(error, reply.result);
            });
            child.stdin.on('error', () => {});
            child.stdin.end(JSON.stringify(Object.assign({}, data || {}, { method: method, settings: requestSettings })));
        });
    };
    function remember(item) {
        if (!item || !VKID.test(String(item.vk_id))) throw new Error('VK вернул некорректный ролик');
        const id = key(item.vk_id);
        const old = library[id];
        library[id] = Object.assign({}, item, { id: id, seen: Date.now() });
        if (old && old.url && !/\?list=/.test(item.url || '') && /\?list=/.test(old.url)) library[id].url = old.url;
        const protectedIds = lists.history.concat(lists.favorites);
        Object.keys(library).sort((a, b) => (library[b].seen || 0) - (library[a].seen || 0)).slice(1000).forEach(id2 => {
            if (protectedIds.indexOf(id2) < 0 && (!d.cur || d.cur.id !== id2)) delete library[id2];
        });
        return library[id];
    }
    const tiles = items => (items || []).slice(0, 60).map(remember);
    const saved = which => (lists[which] || []).map(id => library[id]).filter(Boolean);
    function announceAccount() {
        d.emit({ ev: 'account', connected: !!settings.token, name: settings.name || '',
            network: settings.proxy ? 'wireguard' : 'direct', user_id:settings.user_id || null });
    }
    const remoteEmit = d.rc.h.emit;
    d.rc.h.emit = ev => {
        if (ev.ev === 'remote_do' && ev.do === 'search') {
            d.search(ev.q, true).catch(e => d.emit({ ev: 'error', msg: e.message }));
            return;
        }
        remoteEmit(ev);
    };
    // These provider hooks must never contact YouTube or its telemetry services.
    d.trackStart = async function () {};
    d.ping = async function () {};
    d.loadSegments = async function () {};
    d.related = async id => d.emit({ ev: 'related', id: id, items: [] });
    d.keepWarm = function () {};
    const warm = require('./audio_prefetch')(d, id => KEY.test(id) && library[id], core.isPlayable);
    d.prefetch = function (id) {
        if (d.client && ['idle','ended','error'].includes(d.state)) warm.request(id);
    };
    d.preparedAudio = warm.prepared;
    d.preparedLookup = warm.lookup;
    d.startingAudio = warm.starting;
    d.cancelPreparedAudio = warm.clear;
    d.ytdlpTick = function () {
        if (d.state !== 'playing' || !d.cur || d.cur.live || !d.fullReady || d.streamWait || d.headWait)return;
        const backgroundReady=!d.videoOn && !!(d.backgroundButtons && d.backgroundButtons.viewHidden || !d.client);
        if(!d.fetcher || backgroundReady)warm.request(d.queue[d.queueIndex + 1],backgroundReady);
    };
    d.prepareQueueAudio = d.ytdlpTick;
    d.ytdlpSoon = function () {};
    d.certTime = function () { return null; };
    let searchGeneration = 0, networkGeneration = 0;
    d.account = new (require('./account').Account)({
        file:path.join(root, 'state/vk-account.json'), pollMs:options.authPollMs,
        request:(method, data, credential) => d.backend(method, data, credential ?
            Object.assign({}, settings, {token:credential.token, user_id:credential.user_id}) : undefined),
        emit:event => d.emit(event), stop:() => d.stop('idle'),
        save:credential => {
            ['token','name','user_id','photo','screen_name'].forEach(key => { delete settings[key]; });
            if (credential) ['token','name','user_id','photo','screen_name'].forEach(key => {
                if (credential[key] !== undefined) settings[key] = credential[key];
            });
            snapshot();
        },
        changed:() => { warm.clear(); networkGeneration++; searchGeneration++; announceAccount(); }
    });
    function page(result) {
        if (Array.isArray(result)) return {items:result,next:null};
        return {items:result && Array.isArray(result.items) ? result.items : [],
                next:result && typeof result.next === 'string' ? result.next : null};
    }
    d.search = async function (q, phone, cursor, append, requestId) {
        const generation = ++searchGeneration, client = d.client;
        q = String(q || '').trim().slice(0, 2048);
        try {
            const isLink = /^(?:https?:\/\/|(?:www\.)?vk(?:video)?\.(?:ru|com)\/|-?\d+_\d+$)/i.test(q);
            const result = page(isLink ? [await d.backend('video', { url: q })] : await d.backend('search', { q:q, cursor:cursor }));
            if (generation !== searchGeneration || client !== d.client) return;
            const items = tiles(result.items); snapshot();
            d.emit({ ev: 'results', requestId:requestId, q:q, items:items, next:result.next, append:!!append, phone:!!phone });
            if (phone && isLink && items.length) d.emit({ ev: 'opened', item: items[0] });
        } catch (e) { if (generation === searchGeneration && client === d.client) d.emit({ ev:'results',requestId:requestId,q:q,items:[],error:e.message,phone:!!phone,append:!!append }); }
    };
    let mixRequest=0, offeredMix=null, playingMix=null;
    function uniqueMixItems(items, previousIds) {
        const seen = new Set(previousIds);
        return items.filter(item => {
            if (item.upcoming || item.playable === false && !item.is_live || seen.has(item.id)) return false;
            seen.add(item.id);
            return true;
        });
    }
    function sameMixQueue(mix) {
        return mix && mix.generation === networkGeneration && d.queue.length === mix.ids.length &&
            d.queue.every((id, i) => id === mix.ids[i]);
    }
    let mixTimer = null;
    function scheduleMix(mix) {
        clearTimeout(mixTimer);
        mixTimer = setTimeout(() => {
            if (d.state === 'playing' && playingMix === mix) extendMix(mix);
        }, Math.max(0, mix.retryAfter - Date.now()));
        mixTimer.unref();
    }
    function extendMix(mix) {
        if (mix.loading) return mix.loading;
        const valid = () => playingMix === mix && d.client === mix.client && sameMixQueue(mix) &&
            d.cur && d.queue[d.queueIndex] === d.cur.id && (!d.cur.stopped || mix.finishing &&
                mix.finishing.clip===d.cur && d.cur.queueEnd && !d.cur.queueEnd.cancelled && mix.finishing.generation===d.gen &&
                mix.finishing.choice===d.itemChoice && mix.finishing.source===d.backgroundButtons.revision);
        if (!valid() || !mix.cursor || Date.now() < mix.retryAfter ||
                d.queueIndex < d.queue.length - 4) return;
        mix.deferred = false;
        mix.loading = appendPage().then(()=>{mix.loading=null;});
        return mix.loading;
        async function appendPage() {
        try {
            // Follow at most four consecutive overlap-only pages. A repeated cursor ends this walk.
            for (let pageNumber = 0; pageNumber < 4 && mix.cursor; pageNumber++) {
                const cursor = mix.cursor;
                const result = page(await d.backend('catalog', {which:'music_mix', cursor:cursor}));
                if (!valid()) return;
                const items = uniqueMixItems(tiles(result.items), mix.ids);
                mix.recentCursors = mix.recentCursors.slice(-31).concat(cursor);
                mix.cursor = mix.recentCursors.indexOf(result.next) >= 0 ? null : result.next;
                if (!items.length) continue;
                const drop = Math.min(d.queueIndex, Math.max(0, d.queue.length + items.length - 250));
                mix.items = mix.items.slice(drop).concat(items);
                mix.ids = mix.items.map(item => item.id);
                d.queue = mix.ids.slice();
                d.queueIndex -= drop;
                snapshot();
                d.emit({ev:'mix_append', ticket:mix.ticket, items:items, drop:drop});
                if(!d.cur.stopped)d.sendState();
                return;
            }
            if (mix.cursor) {
                // VK supplied a fresh cursor after the burst budget. Resume the same queue later.
                mix.retryAfter = Date.now() + 30000;
                mix.deferred = true;
                scheduleMix(mix);
            }
        } catch (error) {
            if (valid()) {
                mix.retryAfter = Date.now() + 30000;
                if(d.diagnostics)d.diagnostics.report(error && error.message || error,'mix','D_MIX','warning');
                d.log('music mix continuation unavailable');
            }
        }
        }
    }
    d.hasQueuePage=()=>playingMix && sameMixQueue(playingMix) && playingMix.client===d.client &&
        playingMix.cursor && (playingMix.loading || Date.now()>=playingMix.retryAfter);
    d.finishQueuePage=function(clip){
        if(d.queueIndex+1!==d.queue.length || !d.hasQueuePage())return;
        const mix=playingMix;
        const end={clip,generation:d.gen+1,choice:d.itemChoice,source:d.backgroundButtons.revision};
        mix.finishing=end;
        return Promise.resolve(extendMix(mix)).then(()=>{if(mix.finishing===end)mix.finishing=null;});
    };
    function resumeMix(ticket) {
        if (typeof ticket !== 'string') return;
        const active = d.cur && !d.cur.stopped || d.restart || d.endedNext;
        if (!active || !playingMix || playingMix.ticket !== ticket || !sameMixQueue(playingMix)) {
            d.emit({ev:'mix_sync', ticket:ticket, active:false});
            return;
        }
        if (playingMix.client !== d.client) {
            // An outstanding request belongs to the old socket and cannot mutate this copy.
            playingMix = Object.assign({}, playingMix, {client:d.client, loading:false});
        }
        d.emit({ev:'mix_sync', ticket:ticket, active:true, items:playingMix.items, index:d.queueIndex});
        if (playingMix.deferred && Date.now() < playingMix.retryAfter) scheduleMix(playingMix);
        else if (d.state === 'playing') extendMix(playingMix);
    }
    d.feed = async function (which, album, cursor, append, ownerId, requestId) {
        const generation = networkGeneration, client = d.client;
        const order=which==='music_mix' ? ++mixRequest : null;
        try {
            if (['home','music','music_mix','tv','kids','movies','shows','sport','live','subscriptions','vk_history','watch_later','mine','favorites','history','channel'].indexOf(which)<0)
                throw new Error('Неизвестный раздел');
            if (['subscriptions','vk_history','watch_later','mine'].indexOf(which)>=0 && !settings.token)
                throw new Error('Войдите в VK, чтобы открыть этот раздел');
            let result;
            if (which === 'favorites' || which === 'history') result = {items:saved(which),next:null};
            else result = page(await d.backend(which === 'home' ? 'home' : 'catalog',
                {which:which,album_id:album,cursor:cursor,owner_id:ownerId}));
            let items = (which === 'favorites' || which === 'history') ? result.items : tiles(result.items);
            if (generation !== networkGeneration || client !== d.client) return;
            let ticket;
            if(which==='music_mix'){
                if(order!==mixRequest)return;
                items=uniqueMixItems(items, []);
                ticket=crypto.randomBytes(12).toString('hex');
                offeredMix={ticket:ticket,items:items,ids:items.map(item=>item.id),recentCursors:[],retryAfter:0,client:client,generation:generation,cursor:result.next};
            }
            snapshot(); d.emit({ev:'feed',requestId:requestId,which:which,items:items,next:ticket ? null : result.next,
                mixTicket:ticket,append:!!append,owner_id:ownerId});
        } catch (e) { if (generation === networkGeneration && client === d.client) d.emit({ev:'feed',requestId:requestId,which:which,items:[],error:e.message,append:!!append,owner_id:ownerId}); }
    };
    let commentsGeneration = 0;
    async function comments(m, requestId) {
        const generation = ++commentsGeneration, network = networkGeneration, client = d.client;
        const current = () => generation === commentsGeneration && network === networkGeneration && client === d.client;
        const reply = {ev:'comments', id:m.id, requestId:requestId, parent:m.parent, offset:m.offset, sort:m.sort};
        try {
            const item = KEY.test(m.id || '') && library[m.id];
            if (!item || !requestId || !['asc','desc'].includes(m.sort) ||
                !Number.isSafeInteger(m.offset) || m.offset < 0 || m.offset > 2147483647 ||
                !Number.isSafeInteger(m.parent) || m.parent < 0 || m.parent > 2147483647)
                throw new Error('Некорректная страница комментариев');
            const result = await d.backend('comments', {vk_id:item.vk_id, parent:m.parent, offset:m.offset, sort:m.sort});
            if (current()) d.emit(Object.assign(reply, {items:result.items, count:result.count, next:result.next}));
        } catch (error) {
            if (current()) d.emit(Object.assign(reply, {error:error.message}));
        }
    }
    const oldState = d.setState.bind(d);
    d.setState = function (state) {
        if (state === 'playing' && d.cur && library[d.cur.id]) {
            lists.history = [d.cur.id].concat(lists.history.filter(x => x !== d.cur.id)).slice(0, 100);
            write(listsFile, lists);
        }
        if(state==='playing' && playingMix)extendMix(playingMix);
        const result=oldState(state);
        if(state==='playing')d.prepareQueueAudio();
        return result;
    };
    const oldLine = d.onLine.bind(d);
    d.onLine = function (line) {
        let m;
        try { m = JSON.parse(line); } catch (e) { return d.emit({ ev: 'error', msg: 'Некорректная команда' }); }
        if (!m || typeof m.cmd !== 'string') return;
        if(d.diagnostics)d.diagnostics.command(m);
        if(m.cmd==='diagnostics')return d.emit({ev:'diagnostics',items:d.diagnostics?d.diagnostics.list():[]});
        if(m.cmd==='diagnostic_client'){
            if(d.diagnostics && typeof m.message==='string'){
                const clientRef=typeof m.clientRef==='string' && /^ui-[A-Za-z0-9-]{1,72}$/.test(m.clientRef)?m.clientRef:null;
                const previous=clientRef && Array.from(d.diagnostics.reports.values()).find(r=>r.operation && r.operation.clientRef===clientRef);
                if(previous){
                    if(!previous.persisted)d.diagnostics.persist(previous);
                    d.emit({ev:'diagnostic_update',diagnostic:d.diagnostics.public(previous)});
                }
                else {
                    const report=d.diagnostics.report(m.message.slice(0,3000),'client',
                        {UI_CONNECTION:'D_UI_CONNECTION',UI_TIMEOUT:'D_UI_TIMEOUT',UI_INPUT:'D_UI_INPUT',UI_ACTION:'D_UI_ACTION',
                            UI_RENDER:'D_UI_RENDER',UI_CACHE:'D_UI_CACHE',UI_HANDLER:'D_UI_HANDLER',
                            UI_HMI:'D_UI_HMI',UI_RUNTIME:'D_UI_RUNTIME'}[m.code] || 'D_UI',null,{clientRef});
                    d.emit({ev:'diagnostic_update',diagnostic:report});
                }
            }
            return;
        }
        if(m.cmd==='diagnostic_trace'){
            if(d.diagnostics && m.kind==='source' && m.data && typeof m.data==='object'){
                const raw=m.data;
                d.diagnostics.note('rpc-result',{role:'MediaSource',method:'selectSource',callId:Number.isInteger(raw.callId)?raw.callId:null,
                    phase:['dispatch','result','rejected'].includes(raw.phase)?raw.phase:null,
                    result:typeof raw.result==='number' || typeof raw.result==='string' && /^[A-Z_]{1,60}$/.test(raw.result)?raw.result:null,
                    error:raw.error && typeof raw.error==='object'?{
                        code:typeof raw.error.code==='string' && /^[A-Za-z0-9_]{1,60}$/.test(raw.error.code)?raw.error.code:null,
                        message:d.diagnostics.clean(raw.error.message).slice(0,400)}:null,
                    revision:Number.isInteger(raw.revision)?raw.revision:null,ms:Number.isFinite(raw.ms)?raw.ms:null});
            }
            return;
        }
        // A previous UI may remain connected during an update. Retired BACK
        // requests cannot recreate a lease, keep the player active, or show an error.
        if (/^back_/.test(m.cmd)) return;
        d.usedAt = Date.now();
        if (m.cmd === 'hello') {
            d.emit({ ev:'hello',service:VERSION,caps:['remote','vkvideo','favorites','hist','auth','subscriptions','pagination','comments'] });
            d.emit({ev:'favorites',ids:lists.favorites.slice()});
            announceAccount(); d.account.say(); d.sendState(); d.sendPositions(); resumeMix(m.mixTicket); return;
        }
        if(m.cmd==='foreground_focus'){
            const s=d.opts.idleSession;
            if(s && s.reply && s.intent===m.intent && s.ticket===m.ticket)
                s.reply(s.foreground()?m.status:'denied');
            return;
        }
        if(m.cmd==='background_view' && (m.value==='hidden' || m.value==='covered') && d.opts.idleSession)
            d.opts.idleSession.visible=false;
        if(m.cmd==='background_view')return ['hidden','visible','covered','focused','source-ready','source-unavailable','source-empty','source-foreign','source-changed','source-error'].includes(m.value) && d.backgroundButtons.view(m.value);
        if(m.cmd==='background_source_changed')return d.backgroundButtons.changed();
        if(m.cmd==='background_source')return d.backgroundButtons.answer(m);
        if(m.cmd==='background_skip')return d.backgroundButtons.press(m).catch(e=>{
            if(d.diagnostics)d.diagnostics.report(e && e.message || e,'buttons','D_BUTTONS','warning');
            d.backgroundButtons.note('native-error');
        });
        if (m.cmd === 'account') return announceAccount();
        if (m.cmd === 'auth_status') return d.account.say();
        if (m.cmd === 'auth_start') return d.account.start();
        if (m.cmd === 'auth_cancel') return d.account.cancel();
        if (m.cmd === 'auth_code') return d.account.code(m.code);
        const requestId = Number.isSafeInteger(m.requestId) && m.requestId > 0 ? m.requestId : undefined;
        if (m.cmd === 'comments') return comments(m, requestId);
        if (m.cmd === 'search') return d.search(m.q, false, m.cursor, m.append, requestId);
        if (m.cmd === 'feed') return d.feed(m.which, m.album, m.cursor, m.append, m.owner_id, requestId);
        if (m.cmd === 'sign_out') return d.account.signOut();
        if (m.cmd === 'clear_cache') {
            return d.stop('idle').then(() => d.sendCacheStatus(true));
        }
        if (m.cmd === 'cache_status') return d.sendCacheStatus();
        if (m.cmd === 'network') {
            if (m.mode !== 'direct' && m.mode !== 'wireguard') return;
            settings.proxy = m.mode === 'wireguard' ? WIREGUARD : '';
            warm.clear(); networkGeneration++; searchGeneration++;
            snapshot(); return announceAccount();
        }
        if (m.cmd === 'favorite') {
            if (!KEY.test(m.id || '') || !library[m.id]) return;
            const has = lists.favorites.indexOf(m.id) >= 0;
            lists.favorites = has ? lists.favorites.filter(id => id !== m.id) : [m.id].concat(lists.favorites).slice(0, 200);
            write(listsFile, lists);
            return d.emit({ ev: 'favorite', id: m.id, on: !has });
        }
        if ((m.cmd === 'next' || m.cmd === 'previous') && m.id !== undefined &&
            (!d.cur || d.cur.stopped || d.cur.id!==m.id || m.generation!==undefined &&
                (d.cur.gen!==m.generation || d.gen!==m.generation))) return;
        if(m.cmd==='stop')playingMix=null;
        if (m.cmd === 'play') {
            if (!KEY.test(m.id || '') || !library[m.id]) return d.emit({ ev: 'error', scope: 'playback', msg: 'Откройте ссылку на ролик заново' });
            if (library[m.id].upcoming || (library[m.id].playable === false && !library[m.id].is_live)) return d.emit({ev:'error',scope:'playback',msg:'Трансляция ещё не началась'});
            // UI 0.4.2 sent its list of IDs as queue; newer clients use items and index.
            if (m.items === undefined && Array.isArray(m.queue)) m.items = m.queue;
            const mix=[offeredMix,playingMix].find(x=>x && x.ticket===m.mixTicket && x.client===d.client &&
                x.generation===networkGeneration && Array.isArray(m.items) && x.ids.length===m.items.length &&
                x.ids.every((id,i)=>m.items[i]===id));
            const client=d.client;
            const session={visible:m.foreground===true,confirmed:false};
            session.foreground=()=>session.visible && !!client && d.client===client;
            if(session.visible && Number.isSafeInteger(m.focusIntent) && m.focusIntent>0){
                session.intent=m.focusIntent;
                session.sameFocus=()=>session.focusEpoch===d.backgroundButtons.revision;
                session.cancelFocus=()=>{
                    if(!session.reply)return;
                    session.visible=false;
                    d.emit({ev:'foreground_focus_cancel',intent:session.intent,ticket:session.ticket});
                    session.reply('denied');
                };
                session.askFocus=verify=>new Promise(resolve=>{
                    if(!session.foreground() || d.opts.idleSession!==session)return resolve('denied');
                    session.ticket=crypto.randomBytes(10).toString('hex');
                    const timer=setTimeout(()=>finish('denied'),3200);
                    function finish(status){
                        clearTimeout(timer);session.reply=null;session.ticket=null;
                        session.focusEpoch=d.backgroundButtons.revision;
                        resolve(['selected','unavailable'].includes(status)?status:'denied');
                    }
                    session.reply=finish;
                    d.emit({ev:'foreground_focus',id:m.id,intent:session.intent,ticket:session.ticket,verify,expires:Date.now()+2400});
                });
            }
            return d.replaceItem(session,transfer=>{
                playingMix=mix || null;
                snapshot();
                return d.play(m.id,m.rect,!!m.fill,m.at,m.quality,[],undefined,m.items,m.index,transfer,true);
            });
        }
        const allowed = ['prefetch', 'play', 'pause', 'resume', 'seek', 'stop', 'video', 'fill', 'quality', 'status', 'positions', 'remote', 'thumb', 'next', 'previous', 'advanceEnded'];
        if (allowed.indexOf(m.cmd) < 0) return d.emit({ ev: 'error', msg: 'Неизвестная команда' });
        return oldLine(JSON.stringify(m));
    };
    d.snapshot = snapshot;
    d.library = () => library;
    d.backgroundButtons = new (require('./background_buttons').BackgroundButtons)(d);
    require('./buffering').install(d);
    d.live = new (require('./live_player').LivePlayer)(d, {config:configFile, python:options.python || PY, spawn:options.liveSpawn});
    d.opts.observePlaybackPath=paths=>{
        const c=d.cur,session=d.opts.idleSession,gen=d.gen,b=d.backgroundButtons,live=c && c.live && d.live.session;
        const a=live?live.audio:d.audio;
        const g=a.grant,file=a.activeFile;
        const current=()=>c && !c.stopped && d.cur===c && d.gen===gen && d.opts.idleSession===session &&
            (!session || !session.reply) && !b.transfer && !d.switching && (!live || live.active && !live.opening && !live.choice) &&
            ['playing','paused'].includes(d.state) && g && d.opts.nativeGrant===g && a.grant===g && a.activeFile===file;
        if(!current() || !file || !require('./audio_identity').conflictsPath(paths,[{file}]))return;
        require('./idle_route').foreignFile(a,paths,current).then(foreign=>{
            if(foreign && current()){
                g.revoked=true;
                if(d.opts.mgaAudio){d.opts.mgaAudio.lost('native file changed');return;}
                return d.stop('idle');
            }
        }).catch(e=>d.log(e.message));
    };
    const onClient = d.onClient.bind(d);
    d.onClient = function (client) {
        onClient(client);
        d.backgroundButtons.note('ui-connected');
        client.on('close', () => {
            if(!d.client)d.backgroundButtons.note('ui-closed');
            if(d.backgroundButtons.transfer && d.backgroundButtons.transfer.client===client)d.stop('idle').catch(()=>{});
            if (!d.client && (d.account.pending || d.account.state === 'starting')) d.account.cancel();
        });
    };
    d.cacheBytes = function () {
        let bytes = 0;
        const visit = (folder, depth) => {
            if (depth > 3) return;
            let names;
            try { names = fs.readdirSync(folder); } catch (error) { return; }
            names.forEach(name => {
                const file = path.join(folder, name);
                try {
                    const stat = fs.lstatSync(file);
                    if (stat.isFile()) bytes += stat.size;
                    else if (stat.isDirectory()) visit(file,depth+1);
                } catch (error) { /* a worker may have removed a temporary file */ }
            });
        };
        core.listCache(d.opts.cacheDir).forEach(item => visit(path.join(d.opts.cacheDir,item.id),0));
        let names=[];
        try { names=fs.readdirSync(d.opts.cacheDir); } catch(e) { /* fresh cache */ }
        for(const name of names.filter(n=>/^vod-seek-[A-Za-z0-9]{6}$/.test(n))){
            const dir=path.join(d.opts.cacheDir,name);
            try { if(fs.lstatSync(dir).isDirectory())visit(dir,0); } catch(e) { /* session ended */ }
        }
        return bytes;
    };
    d.sendCacheStatus = function (afterClear) {
        const event = {ev:'cache',bytes:d.cacheBytes(),policy:'auto',reserve:CACHE_RESERVE};
        if (afterClear) event.cleared = event.bytes === 0;
        return new Promise(resolve => {
            cp.execFile('/bin/df', ['-Pk',d.opts.cacheDir], {env:{LC_ALL:'C'},timeout:2000,maxBuffer:16384}, (error,stdout) => {
                if (!error) {
                    const lines = String(stdout).trim().split('\n'), fields = lines[lines.length-1].trim().split(/\s+/);
                    const free = fields.length >= 6 ? Number(fields[3]) * 1024 : NaN;
                    if (Number.isFinite(free) && free >= 0) {
                        event.free = free; event.available = Math.max(0, free-CACHE_RESERVE);
                    }
                }
                d.emit(event); resolve();
            });
        });
    };
    const start = d.start.bind(d);
    d.start = function () {
        if (!d.opts.noSetuid) { try { d.uid(); } catch (error) { d.log(error.message); } }
        return start();
    };
    const close = d.close.bind(d);
    d.close = async function () {
        d.account.close();
        await d.stop('idle');
        return close();
    };
    if(!d.opts.noSetuid || options.audioChannel)require('./audio_ownership').install(d,Object.assign({python:options.python||PY},options.audioChannel||{}));
    return d;
}

module.exports = { create: create, key: key, VERSION: VERSION };
if (require.main === module) {
    const d = create();
    const fail = e => d.fault(e);
    process.on('uncaughtException', fail);
    process.on('unhandledRejection', fail);
    ['SIGTERM', 'SIGINT', 'SIGHUP'].forEach(signal => process.on(signal, () => {
        setTimeout(() => process.exit(0), 4500);
        d.close().then(() => process.exit(0), () => process.exit(1));
    }));
    d.start().catch(e => {
        try{if(d.diagnostics)d.diagnostics.make(e && e.stack || e,'startup','D_STARTUP','error');}catch(ignore){}
        d.log(e && e.message || e); process.exit(1);
    });
}
