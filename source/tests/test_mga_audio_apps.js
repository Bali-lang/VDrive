'use strict';
// Both production daemons, real files/FDS, Unix control sockets and flock.
// SOME/IP and the media clock are explicit HOST fixtures, not a BMW test.
const EventEmitter=require('events'),PassThrough=require('stream').PassThrough;
const assert=require('assert'),fs=require('fs'),path=require('path'),os=require('os'),cp=require('child_process'),readline=require('readline');
const repo=path.resolve(__dirname,'../..'),create=require('../service/daemon').create;
const ym=require('../../development/yamusic/source/tests/test_native_player');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'mga-apps-')),shared=path.join(root,'shared');fs.mkdirSync(shared,0o700);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const calls=[],engine=cp.spawn('/usr/bin/python3',['-I',path.join(__dirname,'service/mga_engine.py')],{stdio:['pipe','pipe','pipe']});
engine.stderr.on('data',b=>process.stderr.write(b));
let playGate=null,durations=new Map();
let waiting=[];readline.createInterface({input:engine.stdout}).on('line',line=>{const job=waiting.shift();if(job)job(JSON.parse(line));});
const opened=file=>new Promise(resolve=>{waiting.push(resolve);engine.stdin.write(JSON.stringify({path:file})+'\n');});
const s={rows:[],file:'',state:'PLAYER_STATE_STOP',time:0,total:120000,next:200,config:['FILE_NAME','DESCRIPTION'],forward:[]},listeners=[];
function feed(k,v){for(const x of listeners)if(x.name===k)setImmediate(()=>x.onReceive(v));}
function binding(markdown){return{buildProxy:async()=>({
    init:async()=>{},isAvailable:async()=>true,subscribe:async x=>{listeners.push(x);},subscribeToAvailability:async()=>{},
    setValue:async(k,v)=>{if(k==='configureButtonEventForwarding')s.forward=v;},
    getValue:async k=>{
        if(k==='listOfMainConnections')return s.rows.map(r=>Object.assign({},r));
        if(k==='playerState')return s.state;
        if(k==='currentItemPath')return markdown?s.file:(s.file?[{name:s.file}]:[]);
        if(k==='currentItemMetadata')return s.file?[{key:16,value:{stringValue:s.file}}]:s.emptyMeta||[];
        if(k==='currentItemTime'){if(s.state==='PLAYER_STATE_PLAY')s.time+=25;return{elapsed:s.time,total:s.total};}
        if(k==='currentItemMetadataConfig')return s.config;
        if(k==='configureButtonEventForwarding')return s.forward;
        return [];
    },
    callMethod:async function(k,a){
        assert(arguments.length<=3,'native callMethod arity is preserved');
        calls.push([k,Object.assign({},a)]);
        if(k==='getListMainSources')return[{sourceID:1046,name:'OAPGenericMedia'}];
        if(k==='getListMainSinks')return[{sinkID:1024,name:'MediaSink_Front'}];
        if(k==='getListMainConnections')return s.rows.slice();
        if(k==='connect'){
            if(s.rows.length)return{amError:'E_ALREADY_EXISTS',mainConnectionID:s.rows[0].mainConnectionID};
            const id=++s.next;s.rows.push({sourceID:1046,sinkID:1024,connectionState:'CS_CONNECTED',mainConnectionID:id});feed('listOfMainConnections',s.rows.slice());
            return{amError:'E_OK',mainConnectionID:id};
        }
        if(k==='playFile'){if(playGate)await playGate;await opened(a.path);s.file=a.path;s.total=durations.get(a.path)||(a.path.includes('/2-nq')?130000:120000);durations.set(a.path,s.total);s.state='PLAYER_STATE_PLAY';s.time=0;return{EntError:'OK'};}
        if(k==='sendButtonEvent'){assert.strictEqual(a.button,'STOP');s.state='PLAYER_STATE_PAUSE';return{EntError:'OK'};}
        if(k==='disconnect'){s.rows=s.rows.filter(r=>r.mainConnectionID!==a.mainConnectionID);await opened(null);s.file='';s.state='PLAYER_STATE_STOP';feed('listOfMainConnections',s.rows.slice());return{amError:'E_OK'};}
        if(k==='setMetadataConfig'){s.config=a.newConfig;return{EntError:'OK'};}
        if(k==='setTime'){s.time=a.newTimeElapsed;return{EntError:'OK'};}
        if(k==='createPlaylist'||k==='setCombiListMode')return{EntError:'OK'};
        throw Error('Unexpected native call '+k);
    }
})};}
let y,v;
const deadline=setTimeout(()=>{console.error('apps fixture deadline',calls.slice(-12));process.exit(1);},25000);
(async()=>{
    const f=await ym.harness({audioChannel:{directory:shared,python:'/usr/bin/python3'}});y=f.service;durations=f.durations;
    y.player.audio.opts.someip=binding(true);y.player.audio.manager.o.someip=y.player.audio.opts.someip;
    v=create({root:path.join(root,'vdrive'),wireguardInstalled:false,backend:async()=>[],audioChannel:{directory:shared,python:'/usr/bin/python3'},
        player:{noSetuid:true,log:()=>{},someip:binding(false),srcGen:path.join(ym.root,'gen'),catalog:path.join(root,'absent'),etcDir:root,
            sock:path.join(root,'v.sock'),remoteSock:path.join(root,'r.sock'),nft:['/bin/true'],someipRetryMs:5,audioRetryMs:1}});
    v.emit=()=>{};v.client={destroyed:false,write:()=>{},destroy:()=>{}};
    const start=v.start();await start;await v.ready;
    // BMW can retain an idle connected OAP transport across app upgrades.
    // A hidden engine FD prevents adoption even if all getters look empty.
    await opened(null);
    s.rows=[{mainConnectionID:200,sourceID:1046,sinkID:1024,connectionState:'CS_CONNECTED'}];
    s.time=0;s.total=1;s.emptyMeta=[{key:'TITLE',value:{stringValue:''}}];
    const hidden=path.join(root,'unreported.m4a');fs.writeFileSync(hidden,'foreign');await opened(hidden);
    await y.handle({cmd:'play',items:[{type:'track',id:'1',title:'One',durationMs:120000},{type:'track',id:'2',title:'Two',durationMs:130000}],index:0});
    assert.strictEqual(y.player.state,'error','an unreported decoder file keeps the route busy');
    assert(!calls.some(c=>['disconnect','sendButtonEvent','playFile'].includes(c[0])),'no mutation while an unknown file is open');
    await opened(null);
    for(const state of ['PLAYER_STATE_PLAY','PLAYER_STATE_PAUSE']){
        s.state=state;await y.handle({cmd:'resume'});
        assert.strictEqual(y.player.state,'error','an idle transport requires an actual STOP');
    }
    s.state='PLAYER_STATE_STOP';s.time=0;s.emptyMeta=[{key:'TITLE',value:{stringValue:'Other player'}}];
    await y.handle({cmd:'resume'});assert.strictEqual(y.player.state,'error','foreign metadata is not an idle witness');
    s.emptyMeta=[{key:'TITLE',value:{stringValue:''}}];
    const connect=y.player.audio.manager.connect.bind(y.player.audio.manager);
    y.player.audio.manager.connect=async function(){await connect.apply(null,arguments);y.player.invalidate();};
    await y.handle({cmd:'resume'});
    y.player.audio.manager.connect=connect;
    assert.strictEqual(s.rows[0].mainConnectionID,200,'cancel before playFile preserves the unclaimed idle route');
    assert(!fs.existsSync(path.join(shared,'uncertain.json')),'a known cancellation does not quarantine the idle route');
    await y.handle({cmd:'play',items:[{type:'track',id:'1',title:'One',durationMs:120000},{type:'track',id:'2',title:'Two',durationMs:130000}],index:0});
    assert.strictEqual(y.player.state,'playing',JSON.stringify({error:y.player.error,calls:calls.slice(-10)}));
    assert.strictEqual(y.player.audio.connId,200,'YaDrive borrows the proven idle native transport');
    assert(!calls.some(c=>c[0]==='disconnect'||c[0]==='connect'),'idle borrowing needs no forced disconnect or extra connect');
    const media='AUDIO000001',dir=path.join(v.opts.cacheDir,media);fs.mkdirSync(dir,0o711);
    for(const n of ['audio.m4a','index.bin','video.h264'])fs.writeFileSync(path.join(dir,n),'fixture');
    fs.writeFileSync(path.join(dir,'meta.json'),JSON.stringify({title:'Video',duration_s:120,height:360}));
    v.spawnYtdec=()=>{};v.toYtdec=()=>{};
    // Handoff during a retained playFile waits for that RPC, then retires
    // its newly acknowledged file instead of losing cleanup ownership.
    let releaseOpen;playGate=new Promise(r=>{releaseOpen=r;});
    const at=calls.length,changing=y.handle({cmd:'queue_play',index:1});
    for(let i=0;i<600&&!calls.slice(at).some(c=>c[0]==='playFile');i++)await sleep(5);
    assert(calls.slice(at).some(c=>c[0]==='playFile'),'retained file open reached native boundary');
    const taking=v.play(media,'1280x720',false,0,360,null,null,[media],0,null,true);
    for(let i=0;i<200&&y.player.state!=='paused';i++)await sleep(5);
    assert.strictEqual(y.player.state,'paused');
    assert(!calls.slice(at).some(c=>c[0]==='disconnect'),'no final release before pending playFile finishes');
    playGate=null;releaseOpen();await Promise.all([changing,taking]);
    assert.strictEqual(y.player.state,'paused','YaDrive yields to VDrive');
    assert.strictEqual(v.state,'playing',JSON.stringify({state:v.state,calls:calls.slice(-15)}));
    assert(calls.slice(at).some(c=>c[0]==='disconnect'));
    const grant=v.audio.grant,priorRev=v.opts.routeRevision;
    const lease=require('../service/audio_lease');
    const dialRoute=s.rows.find(row=>row.mainConnectionID===v.audio.connId);
    lease.observe(v.opts,s.rows);
    for(const state of ['CS_SUSPENDED',5,'CS_CONNECTED']){
        dialRoute.connectionState=state;lease.observe(v.opts,s.rows);await sleep(330);
        assert.strictEqual(v.state,'playing','mute preserves playback session');
        assert.strictEqual(v.audio.grant,grant);assert(!grant.revoked);
        assert.strictEqual(v.opts.routeRevision,priorRev);
    }
    // Actual ID7 mute/unmute sequence: the same connection re-enters CONNECTING.
    v.onTime({elapsed:10000,total:s.total});
    const videoCommands=[];v.toYtdec=command=>videoCommands.push(command);
    const beforeMute=calls.length;
    for(const transition of ['CS_CONNECTING',1]){
        s.state='PLAYER_STATE_PAUSE';feed('playerState',s.state);
        for(let i=0;i<100 && v.state!=='paused';i++)await sleep(5);
        assert.strictEqual(v.state,'paused','physical PAUSE must freeze the video');
        assert(videoCommands.includes('pause'));videoCommands.length=0;
        const frozen=v.elapsed;
        v.onTime({elapsed:frozen+750,total:s.total});
        assert.strictEqual(v.elapsed,frozen);assert.deepStrictEqual(videoCommands,[]);
        dialRoute.connectionState=transition;lease.observe(v.opts,s.rows);
        dialRoute.connectionState='CS_CONNECTED';lease.observe(v.opts,s.rows);
        s.state='PLAYER_STATE_PLAY';feed('playerState',s.state);
        await sleep(350);
        assert.strictEqual(v.audio.grant,grant,'same track and route survive unmute');
        assert(!grant.revoked);assert.strictEqual(v.opts.routeRevision,priorRev);
        assert.strictEqual(v.state,'playing');
        assert(videoCommands.includes('resume'));videoCommands.length=0;
    }
    assert(!calls.slice(beforeMute).some(c=>['disconnect','playFile','sendButtonEvent'].includes(c[0])));
    const beforePause=calls.filter(c=>c[0]==='connect').length;
    await v.pause();assert.strictEqual(v.state,'paused');assert(s.rows.length,'tracked pause retains the transport');
    await v.resume();assert.strictEqual(v.state,'playing');
    assert.strictEqual(calls.filter(c=>c[0]==='connect').length,beforePause+1,'screen resume acquires one fresh route');
    await v.pause();
    await y.handle({cmd:'resume'});
    assert.strictEqual(y.player.state,'playing',JSON.stringify({error:y.player.error,calls:calls.slice(-15)}));
    assert.strictEqual(v.state,'paused');assert.strictEqual(v.pausedBy,'handoff');
    // Explicit VDrive resume after a handoff acquires once and restores its clip.
    await v.resume();assert.strictEqual(v.state,'playing');assert.strictEqual(y.player.state,'paused');
    v.onTime({elapsed:10000,total:s.total});
    v.holdUnexpectedStop();
    assert.strictEqual(v.state,'paused');
    const beforeUnmute=calls.length;
    v.onPlayerState('PLAYER_STATE_PLAY');
    for(let i=0;i<100 && v.state!=='playing';i++)await sleep(5);
    assert.strictEqual(v.state,'playing','native unmute resumes video on the verified file');
    assert(!calls.slice(beforeUnmute).some(c=>['connect','disconnect','sendButtonEvent','playFile'].includes(c[0])));
    const clip=v.cur,queue=v.queue.slice(),position=v.elapsed;
    const peer=path.join(root,'peer.m4a');fs.writeFileSync(peer,'peer');await opened(peer);s.file=peer;s.state='PLAYER_STATE_PLAY';
    const lostAt=calls.length;v.opts.observePlaybackPath([{name:peer}]);
    for(let i=0;i<100&&v.pausedBy!=='lost_owner';i++)await sleep(5);
    assert.strictEqual(v.state,'paused');assert.strictEqual(v.pausedBy,'lost_owner');
    assert.strictEqual(v.cur,clip);assert.deepStrictEqual(v.queue,queue);assert.strictEqual(v.elapsed,position);
    assert(!calls.slice(lostAt).some(c=>['disconnect','sendButtonEvent','playFile'].includes(c[0])),'VDrive passive yield is local');
    // An unknown non-cooperating source is never forcibly disconnected.
    const busyAt=calls.length;await y.handle({cmd:'resume'});
    assert.notStrictEqual(y.player.state,'playing');
    assert(!calls.slice(busyAt).some(c=>c[0]==='disconnect'||c[0]==='sendButtonEvent'));
    // Restore a free channel to exercise YaDrive's independent loss monitor.
    await opened(null);s.rows=[];s.file='';s.state='PLAYER_STATE_STOP';
    await y.handle({cmd:'resume'});assert.strictEqual(y.player.state,'playing');
    // Zero-volume automation can reopen only an empty route, without handoff.
    y.player.volume({available:true,silent:true,value:0,maximum:62});
    if(y.player.volumePause.running)await y.player.volumePause.running;
    assert.strictEqual(y.player.state,'paused');assert.strictEqual(s.rows.length,0);
    y.player.volume({available:true,silent:false,value:31,maximum:62});
    if(y.player.volumePause.running)await y.player.volumePause.running;
    assert.strictEqual(y.player.state,'playing',y.player.error);
    // Live uses a separate Audio object: first window is fresh, later ones reuse.
    const liveId='LIVE0000001';v.library=()=>({[liveId]:{is_live:true,vk_id:'-1_2',title:'Live'}});
    v.spawnFetchUid=()=>{
        const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.exitCode=null;child.signalCode=null;
        child.kill=()=>{child.signalCode='SIGTERM';child.stdout.end();child.stderr.end();setImmediate(()=>child.emit('close',null,'SIGTERM'));};return child;
    };
    async function window(session,part){
        const dir=path.join(session.dir,'w'+part);fs.mkdirSync(dir);fs.writeFileSync(path.join(dir,'audio.m4a'),'live fixture');
        v.live.open(session,{part,start:part*120000,end:(part+1)*120000,ready:true});await session.pending;
        for(let i=0;i<100&&!session.confirmed;i++){await v.live.poll(session);await sleep(5);}
        assert(session.confirmed,'live native clock confirmed');assert.strictEqual(v.state,'playing');
    }
    await v.play(liveId,'1280x720',false,0,360,null,null,[liveId],0,null,true);
    assert.strictEqual(y.player.state,'playing','preparing an HLS window keeps the previous owner playing');
    const firstLive=v.live.session;await window(firstLive,0);assert.strictEqual(y.player.state,'paused');
    const connects=calls.filter(c=>c[0]==='connect').length;await window(firstLive,1);
    assert.strictEqual(calls.filter(c=>c[0]==='connect').length,connects,'next live window reuses its route');
    await y.handle({cmd:'resume'});assert.strictEqual(y.player.state,'playing');assert.strictEqual(v.pausedBy,'handoff');
    await v.resume();assert(v.live.session&&v.live.session!==firstLive,'live resume creates a new stream session');
    await window(v.live.session,0);await y.handle({cmd:'resume'});assert.strictEqual(y.player.state,'playing');
    const foreign=path.join(root,'foreign.m4a');fs.writeFileSync(foreign,'foreign');await opened(foreign);s.file=foreign;s.state='PLAYER_STATE_PLAY';
    const passive=calls.length;await y.player.audio.checkOwnership();await y.player.chain;
    assert.strictEqual(y.player.state,'paused');
    assert(!calls.slice(passive).some(c=>['disconnect','sendButtonEvent','playFile'].includes(c[0])),'passive loss cannot stop the winner');
    // VDrive must reach its existing idle_route proof with empty-valued native
    // metadata, rather than being rejected by the cooperative pre-check.
    await opened(null);s.file='';s.state='PLAYER_STATE_STOP';s.time=0;s.total=1;
    s.rows=[{mainConnectionID:800,sourceID:1046,sinkID:1024,connectionState:'CS_CONNECTED'}];
    v.opts.idleSession={foreground:()=>true,visible:true,confirmed:false};
    const idleAt=calls.length;await v.play(media,'1280x720',false,0,360,null,null,[media],0,null,true);
    assert.strictEqual(v.state,'playing',JSON.stringify({calls:calls.slice(idleAt)}));
    assert(v.audio.grant.borrowed,'VDrive uses the existing protected borrowed-route path');
    assert(!calls.slice(idleAt).some(c=>c[0]==='disconnect'),'no forced reset of the idle transport');
    await y.handle({cmd:'resume'});assert.strictEqual(y.player.state,'playing',y.player.error);
    assert.strictEqual(v.pausedBy,'handoff','borrowed VDrive route also releases to YaDrive');
    // Capture the MGU case where a finished TV window survives its local audio grant.
    await y.player.pause();
    const pinDir=path.join(v.opts.cacheDir,'.native-vk');
    if(!fs.existsSync(pinDir))fs.mkdirSync(pinDir,0o700);
    const pin=path.join(pinDir,'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.m4a');
    fs.writeFileSync(pin,'private AAC VK-Ride-'+'1'.repeat(32));await opened(pin);
    s.file=pin;s.state='PLAYER_STATE_STOP';s.time=9173;s.total=9173;
    s.rows=[{mainConnectionID:234,sourceID:1046,sinkID:1024,connectionState:'CS_CONNECTED'}];
    feed('listOfMainConnections',s.rows.slice());
    v.opts.idleSession={foreground:()=>true,primary:()=>true,sameFocus:()=>true,askFocus:async()=> 'selected'};
    const from=calls.length;
    await v.play(media,'1280x720',false,0,360,null,null,[media],0,null,true);
    const mutations=calls.slice(from).filter(c=>['disconnect','connect','playFile'].includes(c[0])).map(c=>c[0]);
    assert.deepStrictEqual(mutations,['disconnect','connect','playFile']);
    assert.strictEqual(v.state,'playing');
    await y.handle({cmd:'resume'});
    assert.strictEqual(y.player.state,'playing');
    const previousFile=s.file, cancelledAt=calls.length;
    v.opts.beforeNativeFile=async()=>{
        // BMW retains the last YaDrive path and clock while preparing VDrive's playlist.
        s.file=previousFile;s.time=31503;s.state='PLAYER_STATE_STOP';
        return false;
    };
    v.opts.mgaAudio.userIntent();
    let cancelled=false;
    try{await v.audio.play(path.join(dir,'audio.m4a'));}catch(e){cancelled=true;}
    assert(cancelled);
    assert.deepStrictEqual(calls.slice(cancelledAt).filter(c=>['connect','disconnect','playFile'].includes(c[0])).map(c=>c[0]),
        ['disconnect','connect','disconnect']);
    assert(!fs.existsSync(path.join(shared,'uncertain.json')));
    await y.handle({cmd:'resume'});assert.strictEqual(y.player.state,'playing');
    console.log('mga-audio apps: actual YaDrive/VDrive handoff, retained pause/reuse, paused-owner release and passive loss PASS (HOST native fixture)');
})().catch(e=>{console.error(e.stack);console.error(JSON.stringify({v:v&&{state:v.state,epoch:v.audioEpoch},y:y&&y.player.snapshot(),calls:calls.slice(-15)}));process.exitCode=1;})
.then(async()=>{clearTimeout(deadline);if(y)await y.close();if(v)await v.close();engine.stdin.end();require('../../development/yamusic/source/service/util').remove(root);require('../../development/yamusic/source/service/util').remove(ym.root);});
