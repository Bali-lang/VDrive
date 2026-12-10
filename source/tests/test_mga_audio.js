'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),os=require('os'),cp=require('child_process');
const AudioChannel=require('../service/mga_audio').AudioChannel;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const root=fs.mkdtempSync(path.join(os.tmpdir(),'mga-audio-'));
const channels=[],events=[];
let id=40,route=null,file=null,owner=null,state='PLAYER_STATE_STOP',delayed=null;
function remove(dir){for(const name of fs.readdirSync(dir)){const p=path.join(dir,name);if(fs.lstatSync(p).isDirectory())remove(p);else fs.unlinkSync(p);}fs.rmdirSync(dir);}
async function rejects(p,code){try{await p;throw Error('Expected rejection');}catch(e){if(code)assert.strictEqual(e.code,code);else assert.notStrictEqual(e.message,'Expected rejection');}}
function make(app){
    const control={releaseGate:null};
    const channel=new AudioChannel({app,directory:root,python:'/usr/bin/python3',ackMs:1000,lockMs:1000,transactionMs:3000});channels.push(channel);
    const native=channel.wrap({callMethod:async(name,args)=>{
        events.push(app+':'+name);
        if(name==='connect'){assert.strictEqual(route,null);route={mainConnectionID:++id,sourceID:1046,sinkID:1024,connectionState:'CS_CONNECTED'};owner=app;return{amError:'E_OK',mainConnectionID:id};}
        if(name==='playFile'){if(delayed)await delayed;assert.strictEqual(owner,app);file=args.path;state='PLAYER_STATE_PLAY';return{EntError:'OK'};}
        if(name==='sendButtonEvent'){assert.strictEqual(owner,app,'must not stop another player');state='PLAYER_STATE_STOP';return{EntError:'OK'};}
        if(name==='disconnect'){assert.strictEqual(owner,app,'must not disconnect another player');route=null;file=null;owner=null;return{amError:'E_OK'};}
        throw Error('Unexpected native method');
    }});
    channel.bind({snapshot:async()=>({rows:route?[Object.assign({},route)]:[],file,state}),
        owns:async()=>owner===app&&!!route&&!!file,
        adoptable:async()=>false,
        release:async()=>{if(control.releaseGate)await control.releaseGate;await channel.drain();await native.callMethod('sendButtonEvent',{button:'STOP'});await native.callMethod('disconnect',{mainConnectionID:id});},
        lost:()=>events.push(app+':local-pause'),released:()=>events.push(app+':released')});
    async function open(next,connect){
        return channel.open({file:next,connect:connect!==false,current:()=>true,
            confirm:async()=>owner===app&&file===next?{id:route.mainConnectionID,file}:null},async current=>{
                if(connect!==false)await native.callMethod('connect',{});
                if(current())await native.callMethod('playFile',{path:next});
            });
    }
    return{channel,native,open,control};
}
(async()=>{
    const a=make('yadrive'),b=make('vdrive'),c=make('other');
    a.channel.userIntent();await a.open('/a.flac');
    assert.strictEqual(a.channel.read(a.channel.ownerFile).app,'yadrive');
    // Pausing while retaining the transport keeps its registered owner.
    state='PLAYER_STATE_STOP';assert.strictEqual(a.channel.read(a.channel.ownerFile).app,'yadrive');
    let allowRelease;a.control.releaseGate=new Promise(r=>{allowRelease=r;});
    b.channel.userIntent();const taking=b.open('/b.m4a');
    await sleep(100);assert(!events.includes('vdrive:connect'),'accepted is not a final release ACK');
    allowRelease();await taking;a.control.releaseGate=null;
    assert.strictEqual(owner,'vdrive');assert.strictEqual(a.channel.suspended,true);
    assert(events.indexOf('yadrive:disconnect')<events.indexOf('vdrive:connect'));
    // A verified continuation does not connect or stop another application.
    const before=events.length;await b.open('/b-next.m4a',false);
    assert.deepStrictEqual(events.slice(before),['vdrive:playFile']);
    // A passive loss is local only, even when the foreign player reused our ID.
    owner='foreign';file='/foreign.mp4';const passive=events.length;b.channel.lost('foreign file');
    assert.deepStrictEqual(events.slice(passive),['vdrive:local-pause']);
    await rejects(b.open('/b-again.m4a',false),'CANCELLED');
    assert.strictEqual(owner,'foreign');
    route=null;owner=null;file=null;
    // The kernel lock serializes independent helpers; there is no expiring lease.
    const unlock=await c.channel.lock('handoff.lock',()=>true);let acquired=false;
    const wait=a.channel.lock('handoff.lock',()=>true).then(release=>{acquired=true;return release;});
    await sleep(80);assert.strictEqual(acquired,false);await unlock();await(await wait)();
    const holder=cp.spawn('/usr/bin/python3',['-I',path.join(__dirname,'../service/audio_lock.py'),path.join(root,'handoff.lock'),'1'],{stdio:['pipe','pipe','pipe']});
    holder.stderr.resume();await new Promise((resolve,reject)=>{holder.once('error',reject);holder.stdout.once('data',resolve);});
    let afterDeath=false;const reclaimed=c.channel.lock('handoff.lock',()=>true).then(release=>{afterDeath=true;return release;});
    await sleep(50);assert.strictEqual(afterDeath,false);holder.kill('SIGKILL');await(await reclaimed)();
    // A cancelled playFile may finish, but it never commits a stale owner.
    let release;delayed=new Promise(r=>{release=r;});
    a.channel.userIntent();const pending=a.open('/a-late.flac');
    for(let i=0;i<100&&!events.includes('yadrive:playFile') ;i++)await sleep(5);
    // Wait for this open (the earlier entry already exists).
    while(owner!=='yadrive')await sleep(5);
    a.channel.lost('cancel while opening');release();delayed=null;
    await rejects(pending,'CANCELLED');
    assert(!a.channel.read(a.channel.ownerFile)||a.channel.read(a.channel.ownerFile).session_id!==a.channel.session);
    route=null;owner=null;file=null;
    // Two explicit initiators can only open in complete handoff order.
    b.channel.userIntent();c.channel.userIntent();
    await Promise.all([b.open('/b-race.m4a'),c.open('/c-race.m4a')]);
    assert(['vdrive','other'].includes(owner));
    const last=owner==='vdrive'?b:c;
    // Native failures leave a shared uncertainty barrier, never permission to steal.
    last.channel.wrap({callMethod:()=>Promise.reject(Object.assign(Error('timeout'),{code:'TIMEOUT'}))});
    const failed=last.channel.wrap({callMethod:()=>Promise.reject(Object.assign(Error('timeout'),{code:'TIMEOUT'}))});
    await rejects(failed.callMethod('sendButtonEvent',{}),'TIMEOUT');
    assert(fs.existsSync(last.channel.uncertainFile));
    last.channel.userIntent();await rejects(last.open('/after-timeout.m4a'),'AUDIO_UNCERTAIN');
    console.log('mga-audio: real Unix sockets/flock, handoff, retained pause, passive loss, stale open, races, uncertainty PASS');
})().then(async()=>{for(const channel of channels)await channel.close();remove(root);},async e=>{
    console.error(e.stack);for(const channel of channels)await channel.close().catch(()=>{});remove(root);process.exitCode=1;
});
