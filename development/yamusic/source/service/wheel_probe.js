'use strict';
// One-shot Node 8 diagnostic. Only the three wheel fields and the existing
// OapGenericMedia button notification are observed. All output goes to stdout.
const fs = require('fs'), path = require('path'), cp = require('child_process');
const wheel = {iface:'de.bmw.infotainment.controlelements.SteeringWheelPushButton', instance:'1',
    fields:['statusSearchSwitch1','statusRotarySteps','statusRotaryPress'], reads:[], events:[]};
const player = {iface:'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer', instance:'OapGenericMedia',
    fields:[], reads:['configureButtonEventForwarding'], events:['buttonEventForward']};
const sources = [wheel,player];
function read(file) { return JSON.parse(fs.readFileSync(file,'utf8')); }
function describe(spec, catalog, generate, directory, log) {
    const entry = catalog && catalog.interfaces && catalog.interfaces[spec.iface];
    if (entry) {
        const proxy = {instances:spec.instance}, attributes = {};
        for (const name of spec.fields.concat(spec.reads)) {
            const f = (entry.fields || {})[name];
            const flags = f && ((f.getter && f.getter.id ? 'r' : '') +
                (spec.fields.indexOf(name)>=0 && f.notifier && f.notifier.id ? 's' : ''));
            log(name+' catalog='+(!f?'absent':flags || 'no getter/notifier'));
            if (flags) attributes[name] = flags;
        }
        if (Object.keys(attributes).length) proxy.attributes = attributes;
        const broadcasts = spec.events.filter(name => entry.events && entry.events[name]);
        if (broadcasts.length) proxy.broadcasts = broadcasts;
        if (proxy.attributes || proxy.broadcasts) {
            try {
                const desc = generate(catalog,{proxies:{[spec.iface]:proxy}})[spec.iface];
                if (desc) { log(spec.iface+' descriptor=firmware generator'); return desc; }
            } catch (e) { log('firmware generator: '+e.message); }
        }
    } else log(spec.iface+' catalog entry unavailable');
    try {
        const desc = read(path.join(directory,spec.iface.replace(/\./g,'_')+'.json'));
        log(spec.iface+' descriptor='+directory);
        return desc;
    } catch (e) { log(spec.iface+' generated descriptor unavailable'); return null; }
}
async function observe(binding, descriptions, log, wait) {
    const proxies = [], counts = {}, start = Date.now();
    // Every operation below is awaited. SDK callbacks only record values.
    function tick(fn) { return new Promise((resolve,reject)=>setImmediate(()=>{try { resolve(fn()); } catch(e) { reject(e); }})); }
    let phase = 'setup';
    try {
        for (const spec of sources) {
            const d = descriptions[spec.iface];
            if (!d) continue;
            const instance = d.instances && d.instances[spec.instance];
            log(spec.iface+' instance '+spec.instance+'='+instance);
            if (!Number.isInteger(instance)) continue;
            const fields = (d.fields || {}), events = (d.events || {});
            const names = spec.fields.concat(spec.events), readable = spec.fields.concat(spec.reads);
            for (const name of names.concat(spec.reads)) log(name+' descriptor='+JSON.stringify(fields[name] || events[name] || null));
            try {
                const p = await tick(()=>binding.buildProxy(d,spec.instance));
                proxies.push(p);
                await tick(()=>p.init());
                let online;
                const available = v=>{online=!!v;log(spec.instance+' provider='+online);};
                if (p.subscribeToAvailability) await tick(()=>p.subscribeToAvailability(available)).catch(e=>log('availability subscription: '+e.message));
                if (p.isAvailable) await tick(()=>p.isAvailable()).then(available,e=>log('availability getter: '+e.message));
                for (const name of names) {
                    counts[name] = {setup:0,window:0};
                    const f = fields[name];
                    if (!(f && f.event && f.event.id) && !events[name]) continue;
                    try {
                        await tick(()=>p.subscribe({name,onReceive:value=>{
                            if (phase === 'done') return;
                            const n = ++counts[name][phase];
                            if (n <= 40) log((Date.now()-start)+'ms '+phase+' '+name+' event '+n+' '+String(JSON.stringify(value)).slice(0,500));
                        }}));
                        log(name+' subscribed');
                    } catch (e) { log(name+' subscription failed: '+e.message); }
                }
                if (online) for (const name of readable) {
                    if (!fields[name] || !fields[name].getter || !fields[name].getter.id) continue;
                    await tick(()=>p.getValue(name,700)).then(v=>log(name+' initial getter '+String(JSON.stringify(v)).slice(0,500)),
                        e=>log(name+' getter failed: '+e.message));
                }
            } catch (e) { log(spec.instance+' proxy failed: '+e.message); }
        }
        phase = 'window';
        log(new Date().toISOString()+' Начало записи. За 15 секунд сделайте по очереди шаг вверх, шаг вниз и нажатие правого колёсика либо нажмите обе стрелки.');
        await wait();
        phase = 'done';
        log('notifications='+JSON.stringify(counts));
    } finally {
        for (const p of proxies) if (p.shutdown) await tick(()=>p.shutdown()).catch(e=>log('shutdown: '+e.message));
    }
}
function run(directory) {
    let catalog;
    try { catalog = read('/etc/oap/someip/someip-interfaces.json'); }
    catch (e) { console.log('firmware catalog: '+e.message); }
    const descriptions = {};
    const generate = (db,manifest)=>require('/var/opt/maga-yamusic-d/current/oapgen.js').load('IFConfigGenerator').generate(db,manifest);
    for (const spec of sources) descriptions[spec.iface] = describe(spec,catalog,generate,directory,console.log);
    return observe(require('/usr/lib/someip.node'),descriptions,console.log,()=>new Promise(r=>setTimeout(r,15000)));
}
function reportJournal(since) {
    const r = cp.spawnSync('journalctl',['-u','maga-yamusic-d.service','--since','@'+since,'--no-pager','-o','cat','-n','250'],
        {encoding:'utf8',timeout:2500,maxBuffer:512<<10});
    if (r.status !== 0) { console.log('service journal unavailable'); return; }
    const rows = r.stdout.split(/\r?\n/).filter(line=>/\b(steering wheel|media controls|media buttons):/.test(line));
    console.log('service control records in this window='+rows.length);
    rows.slice(-80).forEach(s=>console.log(s.slice(0,350)));
}
if (require.main === module || __filename === '[stdin]') {
    const stdin = process.argv[1] === '-', since = Math.floor(Date.now()/1000);
    if (stdin || process.argv[2] === '--observe') {
        // On an existing 0.2.3 car this file can also be piped into node -
        // under an external timeout without installing or writing anything.
        Promise.resolve().then(()=>run(process.argv[stdin?2:3] || '/usr/lib/oap-mainapp/src-gen'))
            .then(()=>{if(stdin)reportJournal(since);process.exit(0);},e=>{console.error(e.message);process.exit(1);});
    } else {
        // A wedged native init/shutdown can also block JS timers in the addon process.
        const result = cp.spawnSync(process.execPath,[__filename,'--observe'].concat(process.argv.slice(2)),
            {stdio:'inherit',timeout:25000,killSignal:'SIGKILL'});
        if (result.error) console.error('wheel probe: '+result.error.message);
        reportJournal(since);
        process.exitCode = result.status === null ? 1 : result.status;
    }
}
module.exports = {wheel,player,describe,observe};
