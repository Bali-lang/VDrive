'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),os=require('os');
const service=process.env.TEST_SERVICE || path.resolve(__dirname,'../../service');
const model=require('./idle/native-model'),engine=require('./idle/native-engine')();
const api=require(path.join(service,'daemon')),lease=require(path.join(service,'audio_lease'));
const wait=t=>new Promise(r=>setTimeout(r,t));
const ids=['AAAAAAAAAAA','BBBBBBBBBBB','CCCCCCCCCCC'];
const desc={fields:{
    currentItemId:{schema:{t:'ByteBuffer'},getter:{id:3,reliable:true},event:{id:32771,groups:[1],reliable:true}},
    currentItemPosition:{schema:{t:'Struct',e:[{n:'position',t:'UInt32'},{n:'totalNumber',t:'UInt32'}]},
        getter:{id:8,reliable:true},event:{id:32776,groups:[1],reliable:true}}
}};
async function until(fn,ms=6500,tag='choice'){const end=Date.now()+ms;while(!fn()){if(Date.now()>end)throw Error('native selection timeout: '+tag);await wait(15);}}
async function run(kind){
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'vdrive-native-choice-')),s=model.model(service,engine,'own');
    const d=api.create({root,wireguardInstalled:false,backend:async()=>({items:[]}),player:{noSetuid:true,log(){},resume:false,keep:35}});
    const old={cacheDir:s.opts.cacheDir,stateDir:s.opts.stateDir};
    Object.assign(s.opts,d.opts,old,{log(){},routeNotifications:true});d.opts=s.opts;d.audio=s.a;s.a.playlistSupported=true;
    const notices={},calls=[];
    let currentId=Buffer.alloc(0),currentPosition={position:0,totalNumber:1},nativeAt=Date.now(),nativeBase=200;
    const emit=(k,v)=>{for(const fn of notices[k] || [])fn(v);};
    s.a.mp.subscribe=async({name,onReceive})=>{(notices[name] || (notices[name]=[])).push(onReceive);};
    const get=s.a.mp.getValue.bind(s.a.mp),rpc=s.a.mp.callMethod.bind(s.a.mp);
    s.a.mp.getValue=async k=>{
        if(k==='currentItemId')return currentId;
        if(k==='currentItemPosition')return Object.assign({},currentPosition);
        if(k==='currentItemTime' && s.state==='PLAYER_STATE_PLAY')return {elapsed:nativeBase+Date.now()-nativeAt,total:100000};
        return get(k);
    };
    s.a.mp.callMethod=async(k,q)=>{
        calls.push(k);
        if(k==='createPlaylist'){
            currentId=q.newPlaylist[0].id;currentPosition={position:0,totalNumber:q.newPlaylist.length};
            emit('currentItemId',currentId);emit('currentItemPosition',currentPosition);return {EntError:'OK'};
        }
        if(k==='setCombiListMode')return {EntError:'OK'};
        if(k==='setTime'){
            nativeBase=q.newTimeElapsed;nativeAt=Date.now();return {EntError:'OK'};
        }
        if(k==='sendButtonEvent' && q.button==='PLAY'){
            s.state='PLAYER_STATE_PLAY';nativeBase=200;nativeAt=Date.now();return {EntError:'OK'};
        }
        const result=await rpc(k,q);
        if(k==='playFile'){currentId=Buffer.from(q.path,'utf8');nativeBase=200;nativeAt=Date.now();}
        return result;
    };
    s.a.cc.callMethod=async(k,q)=>{
        calls.push(k);
        if(k==='connect'){s.publish([s.rows[0],model.row(4,'CS_CONNECTED')]);return {amError:'E_OK',mainConnectionID:4};}
        if(k==='disconnect'){s.publish([s.rows[0]]);return {amError:'E_OK'};}
        return {amError:'E_OK'};
    };
    s.publish([s.rows[0]]);
    d.ready=Promise.resolve();d.spawnYtdec=()=>{d.child={};};d.killYtdec=()=>{d.child=null;};
    d.toYtdec=()=>{};d.sendExtras=()=>{};d.loadSegments=async()=>{};d.trackStart=async()=>{};
    const events=[];d.emit=e=>events.push(e);
    try{
        for(const [i,id] of ids.entries()){
            const dir=path.join(s.opts.cacheDir,id);if(!fs.existsSync(dir))fs.mkdirSync(dir);
            for(const name of ['audio.m4a','index.bin','video.h264'])fs.writeFileSync(path.join(dir,name),'item '+i+' '+name);
            fs.writeFileSync(path.join(dir,'meta.json'),JSON.stringify({height:360,title:'Video '+i,duration_s:100}));
            d.library()[id]={id,title:'Video '+i,channel:'Channel',vk_id:'10_'+(i+1)};
        }
        await d.nativePlaylist.attach(s.a,desc);
        await d.play(ids[0],'1280x720',false,0,'360',null,null,ids,0);
        s.a.confirmOpen();await until(()=>s.a.grant.lastPlayingFile===s.a.activeFile,6500,'confirmed file');
        d.nativePlaylist.notePlaying(s.a);await until(()=>d.nativePlaylist.player(s.a.mp).positionBase===0,6500,'position origin');
        d.playerFullscreen=true;
        const cap=d.nativePlaylist.player(s.a.mp).receipt,target=cap.rows[2],before=calls.length;
        assert.strictEqual(d.cur.id,ids[0]);
        if(kind==='seek-reset'){
            d.client={};d.backgroundButtons.viewHidden=false;
            s.state='PLAYER_STATE_STOP';s.time={elapsed:0,total:1};
            d.elapsed=29723;d.total=1693454;d.cur.indexed=true;d.cur.positionIntent={ms:29723};
            await d.hold(29723);
            assert(d.backgroundButtons.transfer.stopObserved);
            assert(d.backgroundButtons.transfer.nativeStopped);
            s.onRequest=async file=>{await s.playing(file);s.state='PLAYER_STATE_STOP';s.time={elapsed:0,total:1};return {EntError:'OK'};};
            await d.replayAt('seek');
            assert.strictEqual(s.state,'PLAYER_STATE_PLAY');
            assert(d.elapsed>=29723 && d.elapsed<31223);
            assert(calls.includes('setTime'));
            assert(!events.some(e=>e.ev==='error'),JSON.stringify(events.filter(e=>e.ev==='error')));
            console.log('PASS observed STOP 0/1 private FD -> confirmed same-file restart -> seek');return;
        }
        if(kind==='unknown'){
            currentId=Buffer.from('NO_SUCH_ID1');emit('currentItemId',currentId);await wait(260);
        }else if(kind==='source-change'){
            d.backgroundButtons.revision++;
            currentId=Buffer.from(target.native);emit('currentItemId',currentId);await wait(260);
        }else if(kind==='foreign-file'){
            s.path=[{name:'/foreign/audio.m4a'}];
            currentId=Buffer.from(target.native);emit('currentItemId',currentId);await wait(300);
        }else{
            // Exact state sent by the user: our pin/FD remain, STOP has 0/1.
            s.state='PLAYER_STATE_STOP';s.time={elapsed:0,total:1};
            d.onPlaybackError({event:'ITEM_UNPLAYABLE'});d.onPlayerState('PLAYER_STATE_STOP');
            if(kind==='position'){
                currentPosition={position:2,totalNumber:cap.rows.length};emit('currentItemPosition',currentPosition);
            }else{
                currentId=Buffer.from(target.native);emit('currentItemId',currentId);
                emit('currentItemId',currentId); // one native choice, several notifications
                if(kind==='virtual-meta')s.meta=[{key:'FILE_NAME',value:{stringValue:target.native}}];
            }
            await until(()=>d.cur && d.cur.id===ids[2] && d.state==='playing' && s.a.activeFile &&
                fs.statSync(s.a.activeFile).ino===fs.statSync(path.join(s.opts.cacheDir,ids[2],'audio.m4a')).ino);
            assert(d.playerFullscreen,'native HUD selection preserves fullscreen');
            assert.strictEqual(d.queueIndex,2,'chosen third row is not treated as NEXT');
            assert.strictEqual(calls.slice(before).filter(x=>x==='playFile').length,1);
            assert(!events.some(e=>e.ev==='error'),JSON.stringify(events.filter(e=>e.ev==='error')));
            const newCap=d.nativePlaylist.player(s.a.mp).receipt;
            const at=calls.length;
            emit('currentItemId',Buffer.from(target.native));await wait(220);
            assert.strictEqual(calls.length,at,'an old list token cannot select a new queue item');
            assert.notStrictEqual(cap.rows[0].native,newCap.rows[0].native);
        }
        if(['unknown','source-change','foreign-file'].includes(kind)){
            assert.strictEqual(d.cur.id,ids[0]);assert(!calls.slice(before).includes('playFile'));
        }
        console.log('PASS native HUD selection '+kind);
    }catch(e){
        const cap=d.nativePlaylist.player(s.a.mp).receipt;
        console.error(JSON.stringify({kind,state:d.state,nativeState:s.state,cur:d.cur && d.cur.id,gen:d.gen,queue:d.queue,
            calls,events:events.filter(x=>x.ev==='error'),cap:cap && {gen:cap.gen,at:cap.at,routeRevision:cap.routeRevision,sourceRevision:cap.sourceRevision},
            alive:cap && d.nativePlaylist.alive(cap),grant:s.a.grant,file:s.a.activeFile,ack:s.a.firstOpenAck}));throw e;
    }finally{
        d.account.close();await s.dispose();require('child_process').execFileSync('rm',['-rf','--',root]);
    }
}
(async()=>{await engine.ready;for(const k of ['seek-reset','id','position','virtual-meta','unknown','source-change','foreign-file'])await run(k);})()
    .catch(e=>{console.error(e.stack);process.exitCode=1;}).then(()=>engine.close());
