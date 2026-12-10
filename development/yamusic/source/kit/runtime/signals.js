'use strict';
/**
 * signals.js - read live vehicle signals over SOME/IP.
 *
 * Interface configs come from the app's own oap_<uid>/someipInterfaces/,
 * which the installer generates from the app's manifest.json with BMW's own
 * generator (kit/tools/oapgen) against the unit's master catalog
 * /etc/oap/someip/someip-interfaces.json - exactly what MainApp does when it
 * installs an app. So any interface/field listed in app.json "signals" is
 * reachable, not just the trimmed MainApp subset.
 *
 *   const sub = await signals.watch('de.bmw.infotainment.vehicle.CDS', '1', {
 *       statusEngineSpeed2: (v) => rpm = v.actualValueRPMEngineCrankshaft,
 *   });
 *   sub.available  // true once the provider (the car) answers
 */
const fs = require('fs');
const path = require('path');

let someip = null;
try { someip = require('someip'); } catch (e) { /* host preview / not installed */ }

const APP_ROOT = path.resolve(__dirname, '..', '..', '..');
const DIRS = [path.join(APP_ROOT, 'someipInterfaces'), path.join(__dirname, '..', '..', 'someipdefs')];

// The native binding deadlocks (main thread stuck on a futex) when buildProxy/
// init run inline inside the app's promise chains next to the SDK's own SOME/IP
// traffic. The SDK always calls them from a fresh setImmediate tick, one at a
// time - do the same.
let chain = Promise.resolve();
function nativeTick(fn) {
    const run = () => new Promise((resolve, reject) => setImmediate(() => { try { Promise.resolve(fn()).then(resolve, reject); } catch (e) { reject(e); } }));
    const p = chain.then(run, run);
    chain = p.catch(() => {});
    return p;
}

function loadConfig(iface) {
    const f = iface.replace(/\./g, '_') + '.json';
    for (const d of DIRS) {
        try { return JSON.parse(fs.readFileSync(path.join(d, f), 'utf8')); } catch (e) { /* next */ }
    }
    throw new Error('no SOME/IP config for ' + iface + ' (add it to app.json "signals")');
}

/**
 * Build a proxy and subscribe to fields. handlers = { fieldName: fn(value) }.
 * Also does an initial getValue() for fields that have a getter, so values
 * show up without waiting for the next change.
 * opts.pollMs: also re-read those fields that often while the provider is available - for
 * fields a car may not notify (BMW's x_call only ever reads TPMS, it never subscribes).
 * opts.capture: pure JS snapshot taken on native receipt, delivered as {value}
 * to the handler's second argument after deferral. Must not call the addon.
 */
async function watch(iface, instance, handlers, log, opts) {
    const res = { iface, available: false, proxy: null, error: null, shutdown: () => Promise.resolve() };
    if (!someip) { res.error = 'someip native module not available'; return res; }
    try {
        const cfg = loadConfig(iface);
        const p = await nativeTick(() => someip.buildProxy(cfg, String(instance)).then((px) => px.init().then(() => px)));
        res.proxy = p;
        const fields = Object.keys(handlers || {});
        const delivered = {}, subscriptions = [];
        let generation = 0, stopped = false, poll;
        res.shutdown = () => {
            stopped = true; clearInterval(poll);
            return nativeTick(() => p.shutdown && p.shutdown()).catch(() => {});
        };
        const fetchAll = () => fields.forEach((f) => {
            if (!stopped && !(opts && opts.initial === false) && cfg.fields && cfg.fields[f] && cfg.fields[f].getter && cfg.fields[f].getter.id) {
                const before = delivered[f], epoch = generation;
                nativeTick(() => p.getValue(f, 3000)).then((v) => {
                    if (!stopped && epoch === generation && before === delivered[f]) handlers[f](v);
                }).catch(() => {});
            }
        });
        for (const f of fields) {
            try {
                await on(p, f, (v, captured) => { if (!stopped) { delivered[f] = (delivered[f] || 0) + 1; handlers[f](v,captured); } }, log,
                    opts && opts.capture);
                subscriptions.push(f);
            } catch (e) {
                if (log) log.warn('subscribe ' + iface + '.' + f + ': ' + e);
            }
        }
        if (fields.length && !subscriptions.length) res.error = 'no subscribed fields: ' + fields.join(', ');
        try {
            await onAvailable(p, (available) => {
                if (stopped) return;
                res.available = available; generation++;
                if (opts && opts.availability) opts.availability(available);
                if (available) setImmediate(fetchAll);
            });
        } catch (error) { if (log) log.warn('availability ' + iface + ': ' + error); }
        if (opts && opts.pollMs) poll = setInterval(() => { if (res.available) fetchAll(); }, opts.pollMs);
    } catch (e) {
        res.error = String(e);
        if (log) log.warn('signals ' + iface + ': ' + e);
    }
    return res;
}

/** Call a method on an interface instance (e.g. UDS over InternalTasu). */
async function proxy(iface, instance) {
    if (!someip) throw new Error('someip native module not available');
    const cfg = loadConfig(iface);
    return nativeTick(() => someip.buildProxy(cfg, String(instance)).then((p) => p.init().then(() => p)));
}

/** Call a method on a proxy from proxy(); params = the method's argument struct. */
function call(p, method, params, timeoutMs) {
    return nativeTick(() => p.callMethod(method, params || {}, timeoutMs || 5000));
}

/**
 * Write a field that has a setter (e.g. ConditionBasedServicesLegacy.cBSReset) on a proxy from
 * proxy() or watch().proxy, as BMW's SDK does (_someIpProxy.setValue). value = the field's struct;
 * resolves when the provider took it. Needs "w" in the field's app.json flags, or the installer
 * leaves the setter out of the app's interface config.
 */
function set(p, field, value, timeoutMs) {
    return nativeTick(() => p.setValue(field, value, timeoutMs || 5000));
}

/** Subscribe to a broadcast/event or field on a proxy from proxy(). */
function on(p, name, fn, log, capture) {
    return nativeTick(() => p.subscribe({ name, onReceive: (v) => {
        let captured;
        try{if(capture)captured={value:capture()};}catch(error){if(log)log.warn(name+': '+error);return;}
        setImmediate(() => {
        try { fn(v,captured); } catch (e) { if (log) log.warn(name + ': ' + e); }
        });
    } }));
}

/** Availability of a proxy's provider; fn(bool) on every change. */
async function onAvailable(p, fn) {
    let last, notified = 0;
    function update(v) { if (!!v !== last) { last = !!v; fn(last); } }
    if (p.subscribeToAvailability) await nativeTick(() => p.subscribeToAvailability((a) => { notified++; setImmediate(() => update(a)); }));
    const before = notified;
    if (p.isAvailable) {
        const value = await nativeTick(() => p.isAvailable());
        if (before === notified) update(value);
    }
}

module.exports = { watch, proxy, call, set, on, onAvailable, loadConfig, hasNative: () => !!someip };
