'use strict';
const assert = require('assert'), probe = require('../service/wheel_probe');
const wheel=probe.wheel, player=probe.player, logs=[], handlers={}, gets=[], closed=[],mutations=[];
const catalog={interfaces:{[wheel.iface]:{fields:{
    statusSearchSwitch1:{getter:{id:0},notifier:{id:57}},
    statusRotarySteps:{getter:{id:27},notifier:{id:58},setter:{id:91}},
    statusRotaryPress:{getter:{id:28},notifier:{id:0}}}},
    [player.iface]:{fields:{configureButtonEventForwarding:{getter:{id:29},setter:{id:92},notifier:{id:59}}},
        events:{buttonEventForward:{id:60}}}}};
function generate(db,manifest){
    const iface=Object.keys(manifest.proxies)[0],p=manifest.proxies[iface];
    assert.strictEqual(db,catalog);
    if(iface===wheel.iface)assert.deepStrictEqual(p,{instances:'1',attributes:{statusSearchSwitch1:'s',statusRotarySteps:'rs',statusRotaryPress:'r'}});
    else assert.deepStrictEqual(p,{instances:'OapGenericMedia',attributes:{configureButtonEventForwarding:'r'},broadcasts:['buttonEventForward']});
    const d={instances:{[p.instances]:33},fields:{},events:{}};
    Object.keys(p.attributes).forEach(name=>{
        const f=db.interfaces[iface].fields[name],flags=p.attributes[name];
        d.fields[name]={schema:{t:'Struct',e:[{n:'fixtureValue',t:'Int16'}]}};
        if(flags.includes('r'))d.fields[name].getter=f.getter;
        if(flags.includes('s'))d.fields[name].event=f.notifier;
    });
    (p.broadcasts||[]).forEach(name=>{d.events[name]=db.interfaces[iface].events[name];});
    return {[iface]:d};
}
const bind={buildProxy:async(d,id)=>({
    init:async()=>{},shutdown:async()=>closed.push(id),isAvailable:async()=>true,
    subscribeToAvailability:()=>{throw new Error('optional observer unavailable');},
    getValue:async name=>{gets.push(name);return {fixtureValue:0};},
    subscribe:async ev=>{handlers[ev.name]=ev.onReceive;if(ev.name==='statusRotarySteps')ev.onReceive({fixtureValue:99});},
    setValue:()=>mutations.push('setValue'),callMethod:()=>mutations.push('callMethod')
})};
(async()=>{
    const d={};[wheel,player].forEach(s=>{d[s.iface]=probe.describe(s,catalog,generate,'/absent',s=>logs.push(s));});
    await probe.observe(bind,d,s=>logs.push(s),async()=>{
        assert.deepStrictEqual(Object.keys(handlers).sort(),['buttonEventForward','statusRotarySteps','statusSearchSwitch1']);
        handlers.statusRotarySteps({fixtureValue:-4});handlers.statusRotarySteps({fixtureValue:7});
        handlers.buttonEventForward({button:'ITEM_NEXT'});
    });
    assert.deepStrictEqual(gets,['statusRotarySteps','statusRotaryPress','configureButtonEventForwarding']);
    assert.deepStrictEqual(mutations,[]);
    assert.deepStrictEqual(closed,['1','OapGenericMedia']);
    const counts=JSON.parse(logs.find(s=>s.startsWith('notifications=')).slice('notifications='.length));
    assert.deepStrictEqual(counts.statusRotarySteps,{setup:1,window:2});
    assert.deepStrictEqual(counts.statusRotaryPress,{setup:0,window:0});
    assert(logs.some(s=>s.includes('window statusRotarySteps event 1 {"fixtureValue":-4}')));
    assert(logs.some(s=>s.includes('statusRotaryPress initial getter')));
    console.log('PASS: live catalog flags, generated schema, raw wheel/forward events, separate initial values, no setters/methods and proxy shutdown');
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
