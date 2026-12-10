'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const URL = require('url').URL, U = require('./util');

const MIB = 1024 * 1024, MAX_TRACK = 256 * MIB, PAGE = 30;
const LIMITS = [0, 250, 500, 1024, 2048, 3072, 4096];
const DEFAULTS = {enabled: false, limitMb: 500, mode: 'online'};
const ID = /^[0-9]{1,24}$/;
const incomplete = () => U.error('Яндекс вернул неполный список любимых треков.', 'INCOMPLETE');
const cancelled = () => U.error('Загрузка отменена.', 'CANCELLED');

function settings(base, values) {
    const prefs = Object.assign({}, base);
    ['enabled', 'limitMb', 'mode'].forEach(key => {
        if (values && values[key] !== undefined) prefs[key] = values[key];
    });
    if (typeof prefs.enabled !== 'boolean' || LIMITS.indexOf(prefs.limitMb) < 0 ||
        ['online', 'offline'].indexOf(prefs.mode) < 0) {
        throw U.error('Некорректные настройки загрузок.', 'BAD_REQUEST');
    }
    return prefs;
}

function cover(value) {
    if (!value) return '';
    try {
        const url = new URL(String(value).slice(0, 1800));
        const host = url.hostname;
        if (url.protocol !== 'https:' || url.username || url.password || url.port ||
            !(host === 'music-avatars.music.yandex.net' || /^avatars(?:\.mds)?\.yandex\.(net|ru)$/.test(host))) return '';
        // Only numeric image dimensions belong in a persistent library index.
        const dimensions = [];
        for (const [name, size] of url.searchParams) {
            if ((name === 'w' || name === 'h') && /^[1-9][0-9]{0,3}$/.test(size)) dimensions.push(name + '=' + size);
        }
        return url.origin + url.pathname + (dimensions.length ? '?' + dimensions.join('&') : '');
    } catch (e) { /* Optional catalog image. */ }
    return '';
}

function catalog(raw) {
    if (!raw || (raw.type && raw.type !== 'track') || !ID.test(String(raw.id))) return null;
    return {
        type: 'track', id: String(raw.id), title: String(raw.title || 'Без названия').slice(0, 500),
        artist: String(raw.artist || '').slice(0, 500), cover: cover(raw.cover),
        artistId: ID.test(String(raw.artistId)) ? String(raw.artistId) : '',
        albumId: ID.test(String(raw.albumId)) ? String(raw.albumId) : '',
        albumTitle: String(raw.albumTitle || '').slice(0, 500),
        durationMs: Math.max(0, Math.min(86400000, Number(raw.durationMs) || 0)),
        available: raw.available !== false, liked: raw.liked === true, explicit: raw.explicit === true
    };
}

// Select display fields individually. The worker's CDN URLs and credentials must
// never enter the account index or an IPC event.
function sourceInfo(raw, requested) {
    raw = raw || {};
    if ((raw.codec && ['mp3','flac'].indexOf(raw.codec)<0) || ['preview', 'smart_preview'].indexOf(raw.quality) >= 0) {
        throw U.error('Полный аудиотрек недоступен.', 'FORMAT_UNAVAILABLE');
    }
    const info = {codec: raw.codec==='flac'?'flac':'mp3', requestedQuality: raw.requestedQuality === 'lossless' ? 'lossless' : requested,
        quality: /^[a-z0-9_-]{1,24}$/.test(raw.quality || '') ? raw.quality : 'unknown',
        fallback: raw.fallback === true};
    ['bitrateKbps', 'measuredBitrateKbps', 'sampleRate', 'bitsPerSample', 'channels'].forEach(key => {
        if (Number.isFinite(raw[key]) && raw[key] > 0) info[key] = raw[key];
    });
    ['tagsApplied', 'coverEmbedded', 'losslessRequested'].forEach(key => {
        if (typeof raw[key] === 'boolean') info[key] = raw[key];
    });
    if (['original', 'applied', 'unavailable'].indexOf(raw.metadataStatus) >= 0) info.metadataStatus = raw.metadataStatus;
    return info;
}

function stat(file) {
    try { return fs.lstatSync(file); }
    catch (e) { if (e.code !== 'ENOENT') throw e; return null; }
}

function directory(dir, mode) {
    const s = stat(dir);
    if (!s) fs.mkdirSync(dir, mode);
    else if (!s.isDirectory()) throw U.error('Некорректный каталог загрузок.', 'STORAGE');
    if (!s || (s.mode & 0o777) !== mode) fs.chmodSync(dir, mode);
}

function syncFile(file) {
    const fd = fs.openSync(file, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function writeIndex(file, data) {
    const temp = file + '.tmp';
    U.remove(temp);
    const fd = fs.openSync(temp, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(data)); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
    syncFile(path.dirname(file));
}

function autoBytes(rows) {
    let bytes = 0;
    rows.forEach(row => { if (row.auto && !row.manual) bytes += row.bytes; });
    return bytes;
}

function oldest(a, b) {
    return a.lastUsed - b.lastUsed || b.rank - a.rank || a.item.id.localeCompare(b.item.id);
}

// The index is the commit record. A published but unindexed master is garbage;
// removing ownership is committed before unlinking the old master.
class Store {
    constructor(base, uid, clearDamaged) {
        this.dir = path.join(base, uid);
        directory(this.dir, 0o700);
        this.index = path.join(this.dir, 'index.json');
        const empty = {version: 1, prefs: DEFAULTS, rows: [], pending: []};
        if (clearDamaged) writeIndex(this.index, empty);
        const indexStat = stat(this.index);
        if (indexStat && !indexStat.isFile()) throw U.error('Некорректный индекс загрузок.', 'STORAGE');
        if (indexStat && (indexStat.mode & 0o7777) !== 0o600) fs.chmodSync(this.index, 0o600);
        const data = indexStat ? JSON.parse(fs.readFileSync(this.index, 'utf8')) : empty;
        if (data.version !== 1 || !Array.isArray(data.rows) || !Array.isArray(data.pending)) {
            throw U.error('Не удалось открыть список загрузок.', 'STORAGE');
        }
        this.prefs = settings(DEFAULTS, data.prefs);
        this.rows = new Map();
        this.pending = new Map();
        data.pending.forEach(raw => {
            const item = catalog(raw);
            if (item) this.pending.set(item.id, item);
        });
        data.rows.forEach(row => {
            const item = catalog(row.item);
            if (!item || (!row.manual && !row.auto)) return;
            this.rows.set(item.id, {item: item, manual: !!row.manual, auto: !!row.auto,
                rank: Number.isSafeInteger(row.rank) ? row.rank : Number.MAX_SAFE_INTEGER,
                lastUsed: Number(row.lastUsed) || 0, savedAt: Number(row.savedAt) || 0,
                bytes: row.bytes, source: sourceInfo(row.source, 'nq')});
            this.pending.delete(item.id);
        });
        this.reconcile();
    }

    file(id) { return path.join(this.dir, id + '.mp3'); }

    ordered() {
        if (!this.sorted) this.sorted = Array.from(this.rows.values()).sort((a, b) =>
            a.rank - b.rank || b.savedAt - a.savedAt || a.item.id.localeCompare(b.item.id));
        return this.sorted;
    }

    valid(row, s) {
        if (s === undefined) s = stat(this.file(row.item.id));
        return s && s.isFile() && s.size > 0 && s.size <= MAX_TRACK && s.size === row.bytes;
    }

    reconcile() {
        const missing = [];
        this.rows.forEach(row => {
            const file = this.file(row.item.id), s = stat(file);
            if (!this.valid(row, s)) missing.push(row);
            else if ((s.mode & 0o7777) !== 0o644) fs.chmodSync(file, 0o644);
        });
        if (missing.length) this.edit(next => {
            missing.forEach(row => {
                next.rows.delete(row.item.id);
                if (row.manual) next.pending.set(row.item.id, row.item);
            });
        });
        fs.readdirSync(this.dir).forEach(name => {
            const mp3 = /^([0-9]{1,24})\.mp3$/.exec(name);
            if ((mp3 && !this.rows.has(mp3[1])) || name === 'index.json.tmp' || /\.part$/.test(name)) {
                U.remove(path.join(this.dir, name));
            }
        });
    }

    edit(change) {
        const next = {rows: new Map(this.rows), pending: new Map(this.pending), prefs: this.prefs};
        if (change(next) === false) return;
        writeIndex(this.index, {version: 1, prefs: next.prefs, rows: Array.from(next.rows.values()),
            pending: Array.from(next.pending.values())});
        const previous = this.rows;
        Object.assign(this, next);
        this.sorted = null;
        previous.forEach((row, id) => { if (!this.rows.has(id)) U.remove(this.file(id)); });
    }
}

function freshScan() {
    return {rank: null, missing: [], offset: 0, items: new Map(), complete: true, removed: new Set()};
}

class Offline {
    constructor(o) {
        this.o = o;
        this.base = path.join(o.root, 'offline');
        this.staging = path.join(o.root, 'offline-staging');
        U.mkdir(o.root, 0o711);
        directory(this.base, 0o700);
        // The isolated fetch UID cannot traverse the private account store.
        // Player.stop/trim can erase its whole cache, so stage outside it too.
        U.remove(this.staging);
        this.store = null;
        this.active = null;
        this.timer = null;
        this.copies = new Set();
        this.sequence = 0;
        this.closed = false;
        this.resetQueue();
        this.refreshScope();
    }

    resetQueue() {
        this.scan = null;
        this.rank = new Map();
        this.confirmed = false;
        this.queue = new Map();
        this.failed = new Set();
        this.error = '';
        this.retryAt = 0;
    }

    refreshScope() {
        if (this.closed) return null;
        const a = this.o.account() || {};
        const uid = a.connected && ID.test(String(a.uid)) ? String(a.uid) : '';
        const changed = uid !== this.accountUid || a.serial !== this.accountSerial;
        const plusChanged = this.plus !== a.plus;
        this.plus = a.plus;
        if (changed) {
            this.cancelJob();
            this.resetQueue();
            this.store = null;
            this.accountUid = uid;
            this.accountSerial = a.serial;
            if (uid) {
                try { this.store = new Store(this.base, uid); }
                catch (e) {
                    this.error = 'Не удалось открыть индекс загрузок.';
                    this.o.log('offline index: ' + String(e.code || 'STORAGE'));
                }
            }
        }
        if ((changed || plusChanged) && this.store) {
            if (this.plus === false) this.cancelJob();
            else {
                this.retryAt = 0;
                if (this.store.prefs.enabled) this.scan = freshScan();
            }
            this.wake();
        }
        return this.store;
    }

    requireStore() {
        const store = this.refreshScope();
        if (!store && this.accountUid && !this.closed) throw U.error(this.error, 'STORAGE');
        if (!store) throw U.error('Войдите в Яндекс, чтобы открыть загрузки.', 'AUTH_REQUIRED');
        return store;
    }

    changedAccount() {
        this.refreshScope();
        this.emit();
        return this.retired();
    }

    retired() { return this.active && this.active.cancelled ? this.active.promise : Promise.resolve(); }

    cancelJob() {
        const job = this.active;
        if (job && !job.cancelled) {
            job.cancelled = true;
            try {
                const stopping = this.o.cancel(job.owner);
                if (stopping && typeof stopping.then === 'function') {
                    job.stopping = Promise.resolve(stopping).catch(e => this.o.log('offline cancellation: ' + String(e.code || 'ERROR')));
                }
            } catch (e) { this.o.log('offline cancellation: ' + String(e.code || 'ERROR')); }
        }
        return this.retired();
    }

    preferences() {
        const store = this.refreshScope();
        return store ? store.prefs : DEFAULTS;
    }

    snapshot() {
        const store = this.refreshScope();
        const prefs = store ? store.prefs : DEFAULTS;
        const readyIds = store ? Array.from(store.rows.keys()) : [];
        const job = this.active && this.active.store === store ? this.active : null;
        let usedBytes = 0, stagedBytes = 0;
        if (store) store.rows.forEach(row => { usedBytes += row.bytes; });
        if (job && job.dir && stat(job.dir)) fs.readdirSync(job.dir).forEach(name => {
            const s = stat(path.join(job.dir, name));
            if (s && s.isFile()) stagedBytes += s.size;
        });
        return Object.assign({ev: 'offline', count: readyIds.length, readyIds: readyIds, usedBytes: usedBytes,
            autoBytes: store ? autoBytes(store.rows) : 0, error: this.error,
            progress: {phase: job ? job.kind : 'idle', id: job && job.item ? job.item.id : '',
                bytes: stagedBytes, pending: store ? store.pending.size + this.queue.size : 0}}, prefs);
    }

    emit() { if (!this.closed) this.o.emit(this.snapshot()); }

    configure(values) {
        const store = this.requireStore(), old = store.prefs, prefs = settings(old, values);
        const onDisable = values && values.onDisable;
        if (onDisable !== undefined && (prefs.enabled || ['keep', 'remove'].indexOf(onDisable) < 0)) {
            throw U.error('Некорректное действие с автозагрузками.', 'BAD_REQUEST');
        }
        const shrink = prefs.limitMb && (!old.limitMb || prefs.limitMb < old.limitMb);
        store.edit(next => {
            next.prefs = prefs;
            if (onDisable) next.rows.forEach((row, id) => {
                if (!row.auto) return;
                if (row.manual || onDisable === 'keep') next.rows.set(id, Object.assign({}, row, {manual: true, auto: false}));
                else next.rows.delete(id);
            });
            if (shrink) {
                let used = autoBytes(next.rows);
                const rows = Array.from(next.rows.values()).filter(row => row.auto && !row.manual).sort(oldest);
                for (const row of rows) {
                    if (used <= prefs.limitMb * MIB) break;
                    next.rows.delete(row.item.id);
                    used -= row.bytes;
                }
            }
        });
        const job = this.active;
        if (job && (prefs.mode === 'offline' || (job.automatic && (!prefs.enabled || shrink)))) this.cancelJob();
        if (!prefs.enabled || prefs.mode === 'offline') {
            this.scan = null;
            this.queue.clear();
        } else if (!old.enabled || old.mode !== 'online' || (old.limitMb !== prefs.limitMb && !shrink)) {
            this.startScan();
        } else if (shrink) {
            // Keep the least-recently-used eviction effective until a new sync.
            this.scan = null;
            this.queue.clear();
        }
        this.retryAt = 0;
        this.error = '';
        this.wake();
        this.emit();
        return this.retired();
    }

    startScan() {
        this.scan = freshScan();
        this.queue.clear();
        // A fresh snapshot supersedes the old metadata and eviction plan.
        if (this.active && this.active.automatic && this.active.kind !== 'download') this.cancelJob();
    }

    syncLikes() {
        const store = this.requireStore();
        if (store.prefs.enabled && store.prefs.mode === 'online' && this.plus !== false) {
            store.reconcile();
            this.startScan();
            this.retryAt = 0;
            this.error = '';
            this.wake();
            this.emit();
        }
    }

    add(items) {
        const store = this.requireStore();
        if (!Array.isArray(items)) throw U.error('Некорректный список треков.', 'BAD_REQUEST');
        const tracks = items.map(catalog).filter(item => item && (item.available || store.rows.has(item.id)));
        store.edit(next => {
            let changed = false;
            tracks.forEach(item => {
                const row = next.rows.get(item.id);
                if (row && row.manual) return;
                if (row) next.rows.set(item.id, Object.assign({}, row, {manual: true}));
                else next.pending.set(item.id, item);
                changed = true;
            });
            return changed;
        });
        tracks.forEach(item => { this.failed.delete(item.id); this.queue.delete(item.id); });
        this.retryAt = 0;
        this.error = '';
        this.wake();
        this.emit();
    }

    remove(id) {
        const store = this.requireStore();
        id = String(id);
        if (!ID.test(id)) throw U.error('Некорректный идентификатор.', 'BAD_REQUEST');
        if (this.active && this.active.item && this.active.item.id === id) this.cancelJob();
        if (this.scan) this.scan.removed.add(id);
        this.queue.delete(id);
        store.edit(next => {
            const ready = next.rows.delete(id), pending = next.pending.delete(id);
            return ready || pending;
        });
        U.remove(store.file(id));
        this.emit();
        return this.retired();
    }

    clear() {
        let store = this.refreshScope();
        if (!store && this.accountUid && !this.closed) {
            store = this.store = new Store(this.base, this.accountUid, true);
        }
        if (!store) throw U.error('Войдите в Яндекс, чтобы открыть загрузки.', 'AUTH_REQUIRED');
        this.cancelJob();
        this.resetQueue();
        store.edit(next => { next.rows.clear(); next.pending.clear(); });
        store.reconcile();
        this.emit();
        return this.retired();
    }

    browse(page) {
        const store = this.refreshScope();
        page = Math.max(0, Math.floor(Number(page) || 0));
        const rows = store ? store.ordered() : [];
        const items = rows.slice(page * PAGE, (page + 1) * PAGE).map(row => Object.assign({}, row.item));
        return {section: 'downloads', title: 'Загрузки', page: page, items: items, more: (page + 1) * PAGE < rows.length};
    }

    has(id) {
        const store = this.refreshScope(), row = store && store.rows.get(String(id));
        return !!(row && store.valid(row));
    }

    wake(delay) {
        clearTimeout(this.timer);
        if (this.closed || this.active) return;
        this.timer = setTimeout(() => {
            this.timer = null;
            try { this.pump(); }
            catch (e) { this.error = e.message; this.o.log('offline: ' + e.message); this.emit(); }
        }, delay || 0);
        this.timer.unref();
    }

    pump() {
        const store = this.refreshScope();
        if (!store || this.active || store.prefs.mode !== 'online' || this.plus === false) return;
        let item;
        for (const entry of store.pending.values()) {
            if (!this.failed.has(entry.id)) { item = entry; break; }
        }
        const scan = store.prefs.enabled && this.scan;
        let kind = 'download', automatic = !item;
        if (!item && scan) kind = scan.rank ? 'tracks' : 'liked_ids';
        else if (!item && store.prefs.enabled) item = this.queue.values().next().value;
        if (!item && !scan) return;
        if (this.retryAt > Date.now()) return this.wake(this.retryAt - Date.now());
        if (this.o.busy()) return this.wake(250);
        const job = {owner: 'offline-' + (++this.sequence), store: store, kind: kind, item: item,
            scan: scan, automatic: automatic, cancelled: false};
        this.active = job;
        // Install the promise before calling out (including synchronous emit/cancel).
        job.promise = Promise.resolve().then(() => this.run(job)).catch(e => this.fail(job, e)).then(async () => {
            if (job.stopping) await job.stopping;
            clearInterval(job.monitor);
            try { if (job.dir) U.remove(job.dir); }
            catch (e) {
                if (job.store === this.store) {
                    this.error = 'Не удалось очистить временную загрузку.';
                    this.retryAt = Date.now() + 60000;
                }
                this.o.log('offline staging: ' + String(e.code || 'STORAGE'));
            }
            this.active = null;
            if (!this.closed) { this.emit(); this.wake(); }
        });
        job.monitor = setInterval(() => {
            this.refreshScope();
            if (this.o.busy() && !job.promoted) this.cancelJob();
            this.emit();
        }, 750);
        job.monitor.unref();
        this.emit();
    }

    check(job) {
        if (this.refreshScope() !== job.store || job.cancelled || this.closed) throw cancelled();
    }

    async request(job, args) {
        this.check(job);
        if (this.o.busy() && !job.promoted) throw cancelled();
        const value = await this.o.call(job.kind, args, job.owner);
        this.check(job);
        if (this.retryAt) { this.retryAt = 0; this.error = ''; }
        return value;
    }

    async run(job) {
        this.check(job);
        if (job.kind === 'download') return this.download(job);
        const scan = job.scan;
        if (job.kind === 'liked_ids') {
            const value = await this.request(job, {});
            this.check(job);
            if (!value || value.complete !== true || value.more || value.hasMore || !Array.isArray(value.ids) ||
                (value.total !== undefined && value.total !== value.ids.length) ||
                value.ids.some(id => !ID.test(String(id)))) throw incomplete();
            scan.rank = new Map();
            value.ids.forEach(id => {
                id = String(id);
                if (!scan.rank.has(id)) {
                    scan.rank.set(id, scan.rank.size);
                    if (!job.store.rows.has(id)) scan.missing.push(id);
                }
            });
        } else {
            const ids = scan.missing.slice(scan.offset, scan.offset + PAGE);
            const value = await this.request(job, {ids: ids});
            this.check(job);
            if (!value || !Array.isArray(value.items)) throw incomplete();
            if (value.complete === false || value.more) scan.complete = false;
            const batch = new Map();
            value.items.forEach(raw => {
                const item = catalog(raw);
                if (item && ids.indexOf(item.id) >= 0) batch.set(item.id, item);
            });
            ids.forEach(id => {
                const item = batch.get(id);
                if (!item) scan.complete = false;
                else if (item.available) scan.items.set(id, Object.assign({}, item, {liked: true}));
            });
            scan.offset += ids.length;
        }
        if (scan.offset === scan.missing.length) this.finishScan(job.store, scan);
    }

    finishScan(store, scan) {
        store.edit(next => {
            let changed = false;
            next.rows.forEach((row, id) => {
                const liked = scan.rank.has(id);
                if (!liked && !scan.complete) return;
                const rank = liked ? scan.rank.get(id) : Number.MAX_SAFE_INTEGER;
                if (row.auto === liked && row.rank === rank && row.item.liked === liked) return;
                if (!liked && !row.manual) next.rows.delete(id);
                else next.rows.set(id, Object.assign({}, row, {rank: rank, auto: liked,
                    item: Object.assign({}, row.item, {liked: liked})}));
                changed = true;
            });
            return changed;
        });
        this.rank = scan.rank;
        this.confirmed = scan.complete;
        this.queue = scan.items;
        store.rows.forEach((row, id) => this.queue.delete(id));
        store.pending.forEach((item, id) => this.queue.delete(id));
        scan.removed.forEach(id => this.queue.delete(id));
        this.scan = null;
        this.error = scan.complete ? '' : incomplete().message;
    }

    async download(job) {
        const store = job.store, id = job.item.id;
        const quality = this.o.quality && this.o.quality() === 'lossless' ? 'lossless' : 'nq';
        const uid = this.o.uid();
        U.remove(this.staging);
        directory(this.staging, 0o700);
        job.dir = this.staging;
        if (process.getuid() === 0 && uid !== 0) fs.chownSync(job.dir, uid, uid);
        const file = path.join(job.dir, 'audio.mp3'), args = {id: id, path: file, quality: quality};
        // Only auto jobs originate from an authenticated metadata batch. For
        // manual IPC items the provider does its own ID-matched tag lookup.
        if (job.automatic) args.verifiedTrack = job.item;
        if (job.automatic && store.prefs.limitMb) args.budgetBytes = Math.max(0, store.prefs.limitMb * MIB - autoBytes(store.rows));
        const value = await this.request(job, args);
        this.check(job);
        if (process.getuid() === 0 && uid !== 0) fs.chownSync(job.dir, 0, 0);
        const manual = store.pending.has(id);
        if (value && Number.isSafeInteger(value.requiredBytes) && value.requiredBytes > 0) {
            if (args.budgetBytes === undefined || value.requiredBytes <= args.budgetBytes || value.requiredBytes > MAX_TRACK) {
                throw U.error('Некорректный размер трека.', 'MEDIA');
            }
            if (!manual && !this.scan) this.makeRoom(store, id, value.requiredBytes);
            return;
        }
        const s = stat(file);
        if (!value || !s || !s.isFile() || !s.size || s.size > MAX_TRACK ||
            (value.bytes !== undefined && value.bytes !== s.size) || (args.budgetBytes !== undefined && s.size > args.budgetBytes)) {
            throw U.error('Не удалось сохранить полный аудиотрек.', 'MEDIA');
        }
        const timestamp = Date.now(), liked = this.rank.has(id);
        const row = {item: Object.assign({}, job.item), bytes: s.size, source: sourceInfo(value.source, quality),
            manual: manual, auto: job.automatic || (store.prefs.enabled && liked),
            rank: liked ? this.rank.get(id) : Number.MAX_SAFE_INTEGER,
            savedAt: timestamp, lastUsed: timestamp};
        if (Number.isFinite(value.durationMs) && value.durationMs > 0) row.item.durationMs = Math.min(86400000, value.durationMs);
        if (row.auto) row.item.liked = true;
        if (process.getuid() === 0 && s.uid !== 0) fs.chownSync(file, 0, 0);
        fs.chmodSync(file, 0o644);
        syncFile(file);
        fs.renameSync(file, store.file(id));
        try {
            store.edit(next => { next.rows.set(id, row); next.pending.delete(id); });
        } catch (e) {
            if (!store.rows.has(id)) U.remove(store.file(id));
            throw e;
        }
        this.queue.delete(id);
        // Saving artwork is optional and must never delay promoted playback.
        if(this.o.cacheArtwork)this.o.cacheArtwork(row.item);
    }

    makeRoom(store, id, required) {
        const budget = store.prefs.limitMb * MIB - autoBytes(store.rows);
        if (required <= budget) return;
        const candidates = this.confirmed ? Array.from(store.rows.values()).filter(row =>
            row.auto && !row.manual && row.rank > this.rank.get(id)).sort(oldest) : [];
        let available = budget;
        const victims = [];
        for (const row of candidates) {
            victims.push(row.item.id);
            available += row.bytes;
            if (available >= required) break;
        }
        if (available < required) { this.queue.clear(); return; }
        store.edit(next => { victims.forEach(victim => next.rows.delete(victim)); });
        // The next pass retries this newest missing track within the new budget.
    }

    fail(job, e) {
        if (this.closed || job.cancelled || job.store !== this.refreshScope() || e.code === 'CANCELLED') return;
        this.error = String(e.message || 'Ошибка загрузки.').slice(0, 300);
        this.o.log('offline ' + job.kind + ': ' + String(e.code || 'ERROR'));
        const perTrack = ['UNAVAILABLE', 'TRACK_TOO_LARGE', 'FORMAT_UNAVAILABLE', 'MEDIA'].indexOf(e.code) >= 0 ||
            (e.code === 'PLUS_REQUIRED' && this.plus === true);
        if (job.item && perTrack) {
            this.failed.add(job.item.id);
            this.queue.delete(job.item.id);
        } else {
            // Preserve manual intent and the current batch during a network outage.
            this.retryAt = Date.now() + 60000;
        }
    }

    async beforePlayback(id, quality) {
        const store = this.refreshScope(), job = this.active;
        if (!job) return;
        if (store && job.store === store && job.item && job.item.id === String(id) && !job.cancelled) job.promoted = true;
        else this.cancelJob();
        await job.promise;
    }

    cacheParent(target) {
        const cache = path.resolve(this.o.cacheDir), file = path.resolve(target), rel = path.relative(cache, file);
        if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
            throw U.error('Некорректный путь кэша плеера.', 'BAD_REQUEST');
        }
        directory(cache, 0o711);
        let dir = cache;
        for (const name of rel.split(path.sep).slice(0, -1)) {
            dir = path.join(dir, name);
            directory(dir, 0o711);
            if (process.getuid() === 0) {
                const uid = this.o.uid();
                if (uid !== 0) fs.chownSync(dir, uid, uid);
            }
        }
        return file;
    }

    async materialize(id, quality, targetFile) {
        const store = this.refreshScope();
        id = String(id);
        const row = store && store.rows.get(id);
        if (!row) return null;
        const master = store.file(id), initial = stat(master);
        if (!store.valid(row, initial)) { store.reconcile(); this.wake(); this.emit(); return null; }
        if ((initial.mode & 0o7777) !== 0o644) fs.chmodSync(master, 0o644);
        const file = this.cacheParent(targetFile);
        const temp = path.join(path.dirname(file), '.offline-' + crypto.randomBytes(12).toString('hex') + '.part');
        let copy;
        try {
            try { fs.linkSync(master, temp); }
            catch (e) {
                if (['EXDEV', 'EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK'].indexOf(e.code) < 0) throw e;
                // libuv performs a bounded copy outside the Node event loop.
                copy = new Promise((resolve, reject) => fs.copyFile(master, temp, fs.constants.COPYFILE_EXCL,
                    err => err ? reject(err) : resolve()));
                this.copies.add(copy);
                await copy;
            }
            if (this.refreshScope() !== store || !store.rows.has(id)) return null;
            if (copy) {
                const current = stat(master);
                if (!current || current.dev !== initial.dev || current.ino !== initial.ino) return null;
                const fd = fs.openSync(temp, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
                try {
                    const s = fs.fstatSync(fd);
                    if (!s.isFile() || s.size !== initial.size) return null;
                    fs.fchmodSync(fd, 0o644);
                } finally { fs.closeSync(fd); }
            }
            fs.renameSync(temp, file);
            try { store.edit(next => { next.rows.set(id, Object.assign({}, next.rows.get(id), {lastUsed: Date.now()})); }); }
            catch (e) { this.o.log('offline last use: ' + String(e.code || 'STORAGE')); }
            return {path: file, id: id, bytes: row.bytes, durationMs: row.item.durationMs,
                source: Object.assign({}, row.source), offline: true};
        } finally {
            if (copy) this.copies.delete(copy);
            U.remove(temp);
        }
    }

    close() {
        if (!this.closed) {
            this.closed = true;
            clearTimeout(this.timer);
            this.cancelJob();
            const waiting = Array.from(this.copies, p => p.catch(() => {}));
            if (this.active) waiting.push(this.active.promise);
            this.closing = Promise.all(waiting).then(() => {});
        }
        return this.closing;
    }
}

module.exports = {Offline: Offline, sourceInfo: sourceInfo, catalog: catalog};
