'use strict';
// Actual seek/Audio/playlist code + real decoder FD. SOME/IP timing is modeled
// from the two captured MGU CS_CONNECTING failures; no car/network access.
const assert=require('assert'),path=require('path');
const service=process.env.TEST_SERVICE || path.resolve(__dirname,'../../service');
const model=require('./idle/native-model'),engine=require('./idle/native-engine')();
const restart=require(path.join(service,'seek_restart')),ident=require(path.join(service,'audio_identity'));
const diag=require(path.join(service,'seek_diagnostics')),Playlist=require(path.join(service,'native_playlist')).NativePlaylist;
const cases=[
    {name:'photo-route3',id:3,target:248195,total:513360},
    {name:'short-route8',id:8,target:117149,total:228044},
    {name:'long-missing-numeric',id:3,target:5500000,total:14237000,numeric:true,missing:true},
    {name:'permanent-connecting',timeout:true},
    {name:'permanent-missing',timeout:true,missing:true},
    {name:'cancel',negative:true},
    {name:'cancel-foreign-playing',negative:true,releaseCheck:true,foreignPlaying:true},
    {name:'cancel-idle',negative:true,releaseCheck:true},
    {name:'cancel-foreign-fd',negative:true,releaseCheck:true,foreignFD:true},
    {name:'first-read-cancel-foreign',at:1,negative:true,releaseCheck:true,foreignPlaying:true},
    {name:'first-read-cancel-idle',at:1,negative:true,releaseCheck:true},
    {name:'first-read-grant-replaced',at:1,mode:'grant-replaced',negative:true},
    {name:'first-read-revoked',at:1,mode:'revoked',negative:true},
    {name:'grant-replaced',negative:true},
    {name:'grant-after-ready',negative:true,readyThenLose:true},
    {name:'revoked',negative:true},
    {name:'foreign-route',negative:true},
    {name:'duplicate-id',negative:true},
    {name:'disconnected',negative:true},
    {name:'read-rejected',negative:true}
];
async function run(spec){
    const s=model.model(service,engine,'own'),now=Date.now;
    let offset=0;Date.now=()=>now()+offset;
    const id=spec.id || 3,target=spec.target || 5500000;
    const mode=spec.mode || spec.name;
    let reads=0,connected=false,attemptedConnect=false;
    s.publish([s.rows[0]]);
    const base=s.rows[0],pending=()=>model.row(id,spec.numeric?1:'CS_CONNECTING');
    const connect=s.a.cc.callMethod;
    s.a.cc.callMethod=async(k,q)=>{
        const reply=await connect(k,q);
        if(k==='connect'){attemptedConnect=true;s.publish(spec.missing?[base]:[base,pending()]);return {amError:'E_OK',mainConnectionID:id};}
        if(k==='disconnect')s.publish([base]);
        return reply;
    };
    s.a.cc.getValue=async k=>{
        assert.strictEqual(k,'listOfMainConnections');
        if(attemptedConnect){
            reads++;
            if(spec.timeout)offset+=1000;
            if(reads===(spec.at || 2)){
                if(mode==='cancel')s.current=false;
                if(spec.releaseCheck){
                    connected=true;s.publish([base,model.row(id,'CS_CONNECTED')]);s.current=false;
                    if(spec.foreignPlaying){
                        s.state='PLAYER_STATE_PLAY';s.path=[{name:'/foreign/music.m4a'}];
                        s.meta=[{key:'FILE_NAME',value:{stringValue:'/foreign/music.m4a'}}];s.time={elapsed:10000,total:90000};
                    }
                    if(spec.foreignFD){
                        s.state='PLAYER_STATE_STOP';s.path=[{name:s.first}];
                        s.meta=[{key:'FILE_NAME',value:{stringValue:s.first}}];s.time={elapsed:2614,total:228044};
                        await engine.open(s.full);
                    }
                }
                if(mode==='grant-replaced')s.opts.nativeGrant={id:99};
                if(mode==='revoked')s.a.grant.revoked=true;
                if(mode==='foreign-route')s.publish([base,pending(),model.row(99,'CS_CONNECTED')]);
                if(mode==='duplicate-id')s.publish([base,pending(),pending()]);
                if(mode==='disconnected')s.publish([base,model.row(id,'CS_DISCONNECTED')]);
                if(mode==='read-rejected')throw Error('native route read rejected');
            }
            if(!spec.timeout && (!spec.negative || spec.readyThenLose) && reads>=4){
                connected=true;s.publish([base,model.row(id,spec.numeric?2:'CS_CONNECTED')]);
            }
        }
        return s.rows.map(r=>Object.assign({},r));
    };
    if(spec.readyThenLose){
        const ready=s.a.waitSeekRoute;
        s.a.waitSeekRoute=function(current){return ready.call(this,current).then(value=>{
            if(value)require(path.join(service,'audio_lease')).granted(s.a,99);
            return value;
        });};
    }
    const restore={ms:target,seekRestart:{current:()=>s.current,previous:{file:s.first,opened:ident.fileStamp(s.first)}}};
    const c={id:'AAAAAAAAAAA',audioOrigin:target-1000,videoOrigin:target-1000,windowTarget:target,
        seekRestart:restore,durationMs:spec.total || 14237000};
    const d={audio:s.a,cur:c,gen:1,restart:restore,opts:s.opts,videoOn:false,queue:['AAAAAAAAAAA'],queueIndex:0,log(){}};
    const playlist=new Playlist(d);s.a.playlistSupported=true;
    s.opts.beforeNativeFile=(a,current)=>{
        assert(connected,'playlist must not be published before the own route is connected');
        return playlist.beforeFile(a,current);
    };
    const native=s.a.mp.callMethod;
    s.a.mp.callMethod=async(k,q)=>{
        if(['playFile','createPlaylist','setCombiListMode','setTime','sendButtonEvent'].includes(k))
            assert(connected,'no native media control during route wait: '+k);
        if(k==='sendButtonEvent' && q.button==='PLAY'){
            s.calls.push({k,button:q.button});s.state='PLAYER_STATE_PLAY';return {EntError:'OK'};
        }
        if(k==='setTime'){
            s.calls.push({k,ms:q.newTimeElapsed});s.time={elapsed:q.newTimeElapsed,total:60000};return {EntError:'OK'};
        }
        return native(k,q);
    };
    s.onRequest=async file=>{
        assert(connected);await s.playing(file);s.state='PLAYER_STATE_STOP';s.time={elapsed:0,total:60000};
        return {EntError:'OK'};
    };
    Object.assign(s.opts,{audioSeekAttempts:1,audioSeekWaitMs:100,audioSeekPollMs:5});
    try{
        let error;try{await restart.open(d,s.full,1,restore);}catch(e){error=e;}
        if(spec.timeout || spec.negative){
            assert(error,spec.name+' must reject');
            assert.strictEqual(s.calls.filter(c=>c.k==='connect').length,1,'no reconnect retry after provisional-route failure');
            assert(!s.calls.some(c=>['playFile','createPlaylist','setCombiListMode','setTime','sendButtonEvent','disconnect'].includes(c.k)),
                'a rejected or cancelled route wait sends no media controls or disconnect');
            if(spec.timeout){
                assert.strictEqual(restore.seekProgress.result,'route-timeout');
                assert.strictEqual(diag.issue(restore.seekProgress,error.message).code,'S_ROUTE');
                assert(reads>=10 && reads<30,'one bounded readiness budget is used');
            }
            if(spec.name==='read-rejected')assert.strictEqual(diag.issue(restore.seekProgress,error.message).code,'S_READ');
            if(['grant-replaced','grant-after-ready','revoked'].includes(mode))
                assert.strictEqual(diag.issue(restore.seekProgress,error.message).code,'S_ROUTE');
            if(spec.releaseCheck){
                await s.a.release();
                const controls=s.calls.filter(c=>c.k==='disconnect' || c.k==='sendButtonEvent');
                if(spec.foreignPlaying || spec.foreignFD)assert.deepStrictEqual(controls,[],'cancellation never disconnects a foreign player on the same connected ID');
                else assert.deepStrictEqual(controls.map(c=>[c.k,c.id]),[['disconnect',id]],'a provably idle own reservation is released');
            }
        }else{
            if(error)throw error;
            assert(reads>=4);assert.strictEqual(restore.positionConfirmed.target,target);assert.strictEqual(d.elapsed,target);
            assert(s.calls.some(c=>c.k==='createPlaylist'),'exercise actual native playlist hook');
            assert.strictEqual(s.calls.filter(c=>c.k==='playFile').length,1);
            assert.deepStrictEqual(s.calls.filter(c=>c.k==='setTime').map(c=>c.ms),[1000]);
            assert.strictEqual(s.calls.filter(c=>c.button==='PLAY').length,1);
            assert(restore.seekProgress.trace.some(x=>x.result==='waiting-route'));
            assert(restore.seekProgress.trace.some(x=>x.result==='route-ready'));
        }
        console.log('PASS seek route readiness '+spec.name);
    }finally{Date.now=now;await s.dispose();}
}
(async()=>{
    await engine.ready;
    const p={routes:[]};diag.route(p,[model.row(3,'CS_CONNECTED')],3,true);assert(p.routeVisible);
    diag.route(p,undefined,3,false);assert.strictEqual(p.routes,null);assert.strictEqual(p.routeVisible,false);
    for(const spec of cases.filter(x=>!process.env.SEEK_ROUTE_CASE || x.name===process.env.SEEK_ROUTE_CASE))await run(spec);
})()
    .catch(e=>{console.error(e.stack);process.exitCode=1;}).then(()=>engine.close());
