'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),os=require('os');
const Route=require('../service/am_route').Route,U=require('../service/util');
const CC='org.genivi.am.commandinterface.CommandControl';
const folder=fs.mkdtempSync(path.join(os.tmpdir(),'ym-route-lifecycle-'));
function setup(){
    const state={rows:[],calls:[],reads:0,failRead:false,drain:0,disconnectError:false,id:20};
    const descriptions={[CC]:{methods:{getListMainSources:{},getListMainSinks:{}},fields:{listOfMainConnections:{getter:{id:1}}}}};
    const binding={buildProxy:async()=>({init:async()=>{},isAvailable:async()=>true,getValue:async()=>{
        state.reads++;if(state.onRead)state.onRead();if(state.failRead){state.failRead=false;throw new Error('temporary AM getter failure');}
        if(state.drain>0 && --state.drain===0)state.rows=[];
        return state.rows.map(row=>Object.assign({},row));
    },callMethod:async(name,args)=>{
        state.calls.push({name,args});
        if(name==='getListMainSources')return [{sourceID:1046,name:'OAPGenericMedia'}];
        if(name==='getListMainSinks')return [{sinkID:1024,name:'MediaSink_Front'}];
        if(name==='connect'){if(state.raced)return {amError:'E_ALREADY_EXISTS',mainConnectionID:99};state.rows=[{mainConnectionID:state.id,sourceID:1046,sinkID:1024,connectionState:'CS_CONNECTED'}];return {amError:'E_OK',mainConnectionID:state.id++};}
        if(name==='disconnect'){
            if(state.disconnectError)throw new Error('temporary AM disconnect failure');
            state.rows.forEach(row=>{if(row.mainConnectionID===args.mainConnectionID)row.connectionState='CS_DISCONNECTING';});
            state.drain=3;return {amError:'E_OK'};
        }
        throw new Error('unexpected method '+name);
    }})};
    const dir=path.join(folder,String(fs.readdirSync(folder).length));fs.mkdirSync(dir);
    return {state,dir,route:()=>new Route({stateDir:dir,someip:binding,pcmDescriptions:descriptions,routeReleaseWaitMs:120,routePollMs:5,log:()=>{}})};
}
const foreign=(mode='CS_CONNECTED')=>({mainConnectionID:99,sourceID:1046,sinkID:1024,connectionState:mode});
(async()=>{
    let s=setup();s.state.rows=[foreign('CS_DISCONNECTING')];s.state.drain=2;
    let route=s.route();await route.connect(()=>true);assert(await route.owns());
    assert(!s.state.calls.some(call=>call.name==='disconnect'),'a transient foreign release is observed, never forced');await route.release();
    s=setup();s.state.rows=[foreign('CS_DISCONNECTING')];route=s.route();
    let error;try{await route.connect(()=>true);}catch(e){error=e;}
    assert(error && error.code==='AUDIO_RELEASING','a stuck transition has a bounded, distinct error');
    assert(!s.state.calls.some(call=>call.name==='connect'||call.name==='disconnect'));
    s=setup();s.state.rows=[foreign()];route=s.route();error=null;
    try{await route.connect(()=>true);}catch(e){error=e;}assert(error && error.code==='AUDIO_BUSY');
    assert(!s.state.calls.some(call=>call.name==='disconnect'));

    s=setup();s.state.raced=true;route=s.route();error=null;
    try{await route.connect(()=>true);}catch(e){error=e;}
    assert(error && error.code==='AUDIO_BUSY');await route.release();
    assert.strictEqual(route.connId,null);assert(!fs.existsSync(path.join(s.dir,'pcm-route.json')));
    assert(!s.state.calls.some(call=>call.name==='disconnect'),'a concurrent owner cannot become our lease');

    s=setup();route=s.route();await route.connect(()=>true);const owned=route.connId;
    s.state.failRead=true;await route.release();
    assert.strictEqual(route.connId,owned,'a failed getter cannot erase our only ownership reference');
    assert(fs.existsSync(path.join(s.dir,'pcm-route.json')));
    await route.connect(()=>true);assert.strictEqual(s.state.calls.filter(call=>call.name==='connect').length,1);
    await route.release();assert.strictEqual(route.connId,null);assert(!fs.existsSync(path.join(s.dir,'pcm-route.json')));

    s=setup();route=s.route();await route.connect(()=>true);
    const replacement=s.route();await replacement.connect(()=>true);
    assert.strictEqual(replacement.connId,route.connId,'an exact current-process lease can restore a forgotten route');
    assert.strictEqual(s.state.calls.filter(call=>call.name==='connect').length,1);await replacement.release();

    s=setup();route=s.route();await route.connect(()=>true);s.state.disconnectError=true;
    await route.release();assert(route.connId!==null && fs.existsSync(path.join(s.dir,'pcm-route.json')));
    s.state.disconnectError=false;await route.release();assert.strictEqual(route.connId,null);

    s=setup();s.state.rows=[foreign()];
    const boot=fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
    U.write(path.join(s.dir,'pcm-route.json'),{connection:99,pid:99999999,identity:boot+':123',source:1046,sink:1024},0o600);
    route=s.route();error=null;try{await route.connect(()=>true);}catch(e){error=e;}
    assert(error && error.code==='AUDIO_BUSY');
    assert(!s.state.calls.some(call=>call.name==='disconnect'),'a dead owner and a recycled route ID must never trigger disconnect');
    s=setup();route=s.route();await route.connect(()=>true);
    s.state.onRead=()=>{s.state.onRead=null;setImmediate(()=>route.abandon());};
    await route.release();
    assert.strictEqual(route.connId,null);
    assert(!s.state.calls.some(call=>call.name==='disconnect'),'reassignment between readback and native dispatch cancels the queued write');
    console.log('PASS: AM delayed release, bounded wait, foreign ownership, failed getter/disconnect, durable same-process lease and recycled ID refusal');
})().catch(e=>{console.error(e.stack);process.exitCode=1;}).then(()=>U.remove(folder));
