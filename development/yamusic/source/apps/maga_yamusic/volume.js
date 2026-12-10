'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// CommandControl publishes changes in native main-volume units. Its main-sink
// catalogue supplies names and starting levels and may come online after the events.
const IFACE = 'org.genivi.am.commandinterface.CommandControl';
const validId = n => Number.isInteger(n) && n >= 0 && n <= 65535;
const validLevel = n => Number.isInteger(n) && n >= -32768 && n <= 32767;
function supports(cfg) {
    return !!(cfg && cfg.events && cfg.events.volumeChanged);
}
function mute(value) {
    if (value === 'MS_MUTED' || value === 1) return true;
    if (value === 'MS_UNMUTED' || value === 2) return false;
    return null;
}
function payload(value) {
    while (value && typeof value === 'object' && !Array.isArray(value) && value.sinkID === undefined &&
           Object.keys(value).length === 1) value = value[Object.keys(value)[0]];
    return value;
}
function watch(ctx, change) {
    const sinks = new Map(), signals = ctx.signals;
    let proxy, closed = false, online, epoch = 0;
    function log(text) { if (ctx.log && ctx.log.info) ctx.log.info('volume: ' + text); }
    function sink(id) {
        if (!sinks.has(id)) sinks.set(id, {name:'', level:null, muted:null});
        return sinks.get(id);
    }
    function publish(id, s, direction) {
        change({available:true, sink:id, sinkName:s.name, value:s.level, maximum:62, muted:s.muted === true, direction, until:Date.now() + 3500});
    }
    function receive(value) {
        const m = payload(value);
        if (closed || online === false || !m || !validId(m.sinkID) || !validLevel(m.volume)) return;
        const s = sink(m.sinkID), old = s.level;
        if (old === m.volume) return;
        s.level = m.volume;
        publish(m.sinkID, s, old === null ? 0 : Math.sign(s.level - old));
    }
    function receiveMute(value) {
        const m = payload(value);
        if (closed || online === false || !m || !validId(m.sinkID)) return;
        const state = mute(m.muteState), s = sink(m.sinkID);
        if (state === null || state === s.muted) return;
        s.muted = state;
        if (s.level !== null || state) publish(m.sinkID, s, 0);
    }
    async function seed(cfg, ticket) {
        if (!cfg.methods || !cfg.methods.getListMainSinks) return;
        try {
            const r = await signals.call(proxy, 'getListMainSinks', {}, 2000);
            if (closed || ticket !== epoch || !r) return;
            if (r.amError !== undefined && r.amError !== 'E_OK' && r.amError !== 0) { log('getListMainSinks ' + r.amError); return; }
            const result = r.listMainSinks || (Array.isArray(r) ? r : Object.keys(r).map(k => r[k]).find(Array.isArray));
            if (!Array.isArray(result)) { log('getListMainSinks: no list in reply'); return; }
            result.forEach(m => {
                if (!m || !validId(m.sinkID)) return;
                const s = sink(m.sinkID);
                s.name = String(m.name || '').slice(0, 80);
                if (s.level === null && validLevel(m.volume)) s.level = m.volume;
                if (s.muted === null) s.muted = mute(m.muteState);
            });
        } catch (error) { if (!closed && ticket === epoch) log('getListMainSinks: ' + error.message); }
    }
    function shutdown() { if (proxy && proxy.shutdown) Promise.resolve().then(() => proxy.shutdown()).catch(() => {}); }
    Promise.resolve().then(async () => {
        const cfg = signals && signals.loadConfig(IFACE);
        if (!supports(cfg)) throw new Error('нет события volumeChanged');
        proxy = await signals.proxy(IFACE, '1');
        if (closed) { shutdown(); return; }
        await signals.on(proxy, 'volumeChanged', receive, ctx.log);
        if (closed) return;
        change({available:true}); log('volumeChanged subscribed');
        if (cfg.events.sinkMuteStateChanged) {
            try { await signals.on(proxy, 'sinkMuteStateChanged', receiveMute, ctx.log); }
            catch (error) { log('sinkMuteStateChanged: ' + error.message); }
        }
        function availability(on) {
            if (closed || online === on) return;
            online = on; epoch++;
            if (on) { change({available:true}); seed(cfg, epoch); }
            else { sinks.clear(); change({available:false, until:0}); }
        }
        if (closed) return;
        if (signals.onAvailable) {
            try { await signals.onAvailable(proxy, availability); }
            catch (error) { log('availability: ' + error.message); }
        }
        if (online === undefined) availability(true);
    }).catch(error => {
        if (!closed) { change({available:false, until:0, reason:error.message}); log(error.message); }
    });
    return {close:() => { closed = true; shutdown(); }};
}
module.exports = {watch, supports};
