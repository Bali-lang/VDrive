'use strict';
// Regression from a device report: exact firmware spelling and notification order.
const assert=require('assert'),fs=require('fs'),path=require('path'),os=require('os');
const fixture=require('./fixtures/mgu-rotary-20261125.json');
const Gate=require('../service/wheel_gate'),Knurl=require('../apps/maga_yamusic/wheel_knurl');
const tick=()=>new Promise(resolve=>setImmediate(resolve));
(async()=>{
    const schema=Gate.encode(fixture.description);
    assert.strictEqual(schema.readUInt16LE(6),46341);
    assert.strictEqual(schema.readUInt16LE(8),1);
    assert.strictEqual(schema.readUInt16LE(10),32775);
    assert.strictEqual(schema.readUInt16LE(12),32776);
    const old=JSON.parse(JSON.stringify(fixture.description));
    const values=old.fields.statusRotaryPress.schema.e[0].e;
    values.INITSKEINE_BETAETIGUNG=values.INIT__S__KEINE_BETAETIGUNG;delete values.INIT__S__KEINE_BETAETIGUNG;
    assert(Gate.encode(old).equals(schema),'previous firmware spelling remains supported');
    const changed=JSON.parse(JSON.stringify(fixture.description));
    changed.fields.statusRotaryPress.schema.e[0].e.INIT__S__KEINE_BETAETIGUNG=2;
    assert.throws(()=>Gate.encode(changed),'a different wire neutral cannot enable the native filter');
    changed.fields.statusRotaryPress.schema.e[0].e.INIT__S__KEINE_BETAETIGUNG=0;
    changed.fields.statusRotaryPress.schema.e[0].e.RAENDELRAD_GEDRUECKT=2;
    assert.throws(()=>Gate.encode(changed),'a different press code cannot enable the native filter');

    const folder=fs.mkdtempSync(path.join(os.tmpdir(),'ym-mgu-report-')),file=path.join(folder,'lease');
    let gate,watch,owner='playing:7:4';const handlers={},turns=[],clicks=[];
    try{
        const player={state:'playing',gen:7,audio:{ownsConnection:async()=>true}};
        gate=new Gate.WheelGate({wheelGateDescription:fixture.description,wheelGateFile:file,
            wheelGateProbe:async()=>true,player:()=>player,emit:()=>{},log:()=>{}});
        await gate.update();assert(!fs.existsSync(file),'raw notifications alone cannot take wheel ownership');
        watch=Knurl.watch({signals:{watch:async(iface,instance,callbacks,log,options)=>{
            Object.assign(handlers,callbacks);options.availability(true);return {available:true,shutdown:()=>{}};
        }}},()=>owner,delta=>turns.push(delta),()=>clicks.push(owner),null,{availability:on=>gate.setRenderer(on)});
        await tick();await gate.update();
        assert(watch.available());assert(fs.readFileSync(file).equals(schema));
        fixture.events.forEach(event=>handlers[event.field](event.value,{value:owner}));
        assert.deepStrictEqual(turns,[1,-1,1,-1,1,-1,1,-1]);
        assert.deepStrictEqual(clicks,['playing:7:4','playing:7:4'],'both recorded presses must confirm exactly once');
        handlers.statusRotaryPress({operationPushButtonKnurlSteeringWheel:'RAENDELRAD_GEDRUECKT'},{value:owner});
        owner='playing:8:4';
        handlers.statusRotaryPress({operationPushButtonKnurlSteeringWheel:'INIT__S__KEINE_BETAETIGUNG'},{value:owner});
        assert.strictEqual(clicks.length,2,'new track cannot inherit an old held press');
        owner=null;fixture.events.forEach(event=>handlers[event.field](event.value,{value:owner}));
        assert.strictEqual(turns.length,8);assert.strictEqual(clicks.length,2);
        player.state='paused';await gate.update();assert(!fs.existsSync(file));
    }finally{
        if(watch)watch.close();if(gate)gate.close();fs.rmdirSync(folder);
    }
    console.log('PASS: actual MGU schemas enable the guarded lease and replay eight turns/two presses with source ownership checks');
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
