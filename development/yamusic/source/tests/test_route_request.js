'use strict';
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path');
const Route=require('../service/am_route').Route,U=require('../service/util');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'yamusic-request-'));
const tick=()=>new Promise(resolve=>setImmediate(resolve));

// The AudioManager notifier and the fallback probe both run outside the native
// callback stack, so this test drives inspect() directly and waits for the
// deferred release request.
function owned(){
    const route=new Route({stateDir:root,someip:{buildProxy:async()=>({init:async()=>{},isAvailable:async()=>true})},pcmDescriptions:{}});
    route.source=1046;route.sink=1024;route.connId=8;
    route.seen=[];route.onRequest=id=>route.seen.push(id);
    return route;
}
const row=(id,source,sink,state)=>({mainConnectionID:id,sourceID:source,sinkID:sink,delay:0,connectionState:state});

(async()=>{
    const request=owned();
    request.inspect([row(8,1046,1024,'CS_CONNECTED'),row(9,1046,1024,'CS_CONNECTING')]);await tick();
    assert.deepStrictEqual(request.seen,[9],'a foreign connection on our source/sink is a release request');
    request.inspect([row(8,1046,1024,'CS_CONNECTED'),row(9,1046,1024,'CS_CONNECTING')]);await tick();
    assert.deepStrictEqual(request.seen,[9],'the same request is reported once');
    request.inspect([row(8,1046,1024,'CS_CONNECTED')]);await tick();
    assert.deepStrictEqual(request.seen,[9],'our own connection never requests anything');
    request.inspect([row(8,1046,1024,'CS_CONNECTED'),row(10,1046,1024,'CS_CONNECTED')]);await tick();
    assert.deepStrictEqual(request.seen,[9,10],'a new foreign connection is a new request');

    const foreign=owned();
    foreign.inspect([row(8,1046,1024,'CS_CONNECTED'),row(11,129,387,'CS_CONNECTED')]);await tick();
    assert.deepStrictEqual(foreign.seen,[],'another source/sink pair is not our channel');

    const idle=owned();
    idle.connId=null;
    idle.inspect([row(12,1046,1024,'CS_CONNECTING')]);await tick();
    assert.deepStrictEqual(idle.seen,[],'we yield nothing when we hold nothing');

    const junk=owned();
    junk.inspect([null,{mainConnectionID:0,sourceID:1046,sinkID:1024,connectionState:'CS_CONNECTING'},row(13,1046,1024,'CS_DISCONNECTED')]);await tick();
    assert.deepStrictEqual(junk.seen,[],'invalid ids and disconnected leftovers are not requests');

    console.log('PASS: release on request - foreign connection detected once, own/disconnected/other-source ignored, idle daemon never releases');
})().catch(e=>{console.error(e.stack);process.exitCode=1;}).then(()=>U.remove(root));
