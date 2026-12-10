'use strict';
// Host protocol fixtures: exercises the production native backend, not car audio.
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path');
const U=require('../service/util'),Audio=require('../service/audio').Audio,create=require('../service/daemon').create;
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(test){const end=Date.now()+4000;while(!test()){if(Date.now()>end)throw new Error('native fixture timed out');await delay(5);}}
function gate(){let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};}
const CC='org.genivi.am.commandinterface.CommandControl',MP='de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'ym-native-player-'));
const one={type:'track',id:'1',title:'One',durationMs:120000},two={type:'track',id:'2',title:'Two',durationMs:130000};
let app,fixture;
async function harness(extra){
    U.mkdir(path.join(root,'state'),0o700);U.mkdir(path.join(root,'gen'),0o700);
    U.mkdir(path.join(root,'conf'),0o711);
    if(!fs.existsSync(path.join(root,'conf/config.json')))U.write(path.join(root,'conf/config.json'),{quality:extra&&extra.initialQuality||'nq'});
    if(!fs.existsSync(path.join(root,'state/account.json')))U.write(path.join(root,'state/account.json'),
        {uid:'101',access_token:'fixture-token',expires_at:Date.now()+3600000,plus:true});
    const calls=[],events=[],durations=new Map(),route={sourceID:1446,sinkID:2024},s={
        rows:[{mainConnectionID:41,sourceID:10,sinkID:2024,connectionState:'CS_CONNECTED'}],
        path:'',state:'PLAYER_STATE_STOP',time:0,total:120000,next:100,disconnectGate:null,downloadGate:null,offline:false,forward:['STOP'],listeners:new Map()};
    s.feed=(name,value)=>{for(const receive of s.listeners.get(name)||[])receive(value);};
    const options={someip:{},srcGen:path.join(root,'gen'),catalog:path.join(root,'absent'),etcDir:root,stateDir:path.join(root,'state'),
        availWaitMs:30,audioStartWaitMs:200,audioSeekPollMs:5,routeReleaseWaitMs:70,routePollMs:3,nativePollMs:10000,log:()=>{}};
    const base=new Audio(options,{time:()=>{},state:()=>{},error:()=>{}}),descs=await base.descriptions();
    if(extra&&extra.noPath)delete descs.MediaPlayer.fields.currentItemPath;
    else descs.MediaPlayer.fields.currentItemPath={schema:{t:'ArrayD',e:{t:'Struct',
        e:[{n:'id',t:'ByteBuffer'},{n:'name',t:'Utf16D'}]}},getter:{id:99}};
    ['getListMainSources','getListMainSinks','getListMainConnections'].forEach(name=>{descs.CommandControl.methods[name]={};});
    if(extra&&extra.configureFixture)extra.configureFixture({descs,s,options,calls});
    fs.writeFileSync(path.join(root,'gen',CC.replace(/\./g,'_')+'.json'),JSON.stringify(descs.CommandControl));
    fs.writeFileSync(path.join(root,'gen',MP.replace(/\./g,'_')+'.json'),JSON.stringify(descs.MediaPlayer));
    const copy=()=>s.rows.map(row=>Object.assign({},row));
    options.someip={buildProxy:async desc=>({
        init:async()=>{},isAvailable:async()=>true,subscribe:async spec=>{
            if(!s.listeners.has(spec.name))s.listeners.set(spec.name,[]);
            s.listeners.get(spec.name).push(spec.onReceive);
        },
        setValue:async(name,value)=>{assert.strictEqual(name,'configureButtonEventForwarding');s.forward=value.slice();},
        getValue:async name=>{
            if(name==='configureButtonEventForwarding')return s.forward.slice();
            if(name==='listOfMainConnections')return copy();
            if(name==='currentItemPath')return s.pathReply?s.pathReply():s.path?[{id:Buffer.alloc(1),name:s.path}]:[];
            if(name==='currentItemMetadata')return s.metadata||[];
            if(name==='playerState')return s.state;
            if(name==='currentItemTime'){if(s.state==='PLAYER_STATE_PLAY')s.time+=20;return {elapsed:s.time,total:s.total};}
            throw new Error('unexpected getter '+name);
        },
        callMethod:async(name,args)=>{
            calls.push([name,Object.assign({},args)]);
            if(name==='getListMainSources')return [{sourceID:route.sourceID,name:'OAPGenericMedia'}];
            if(name==='getListMainSinks')return [{sinkID:route.sinkID,name:'MediaSink_Front'},{sinkID:1,name:'MainSink',volume:12}];
            if(name==='getListMainConnections')return copy();
            if(name==='connect'){
                assert.strictEqual(args.sourceID,route.sourceID);assert.strictEqual(args.sinkID,route.sinkID);
                assert(!s.rows.some(row=>row.sourceID===route.sourceID),'connect waits for the old route to disappear');
                const id=s.next++;s.rows.push(Object.assign({mainConnectionID:id,connectionState:'CS_CONNECTED'},route));
                return {amError:'E_OK',mainConnectionID:id};
            }
            if(name==='disconnect'){
                if(s.disconnectGate)await s.disconnectGate.promise;
                s.rows=s.rows.filter(row=>row.mainConnectionID!==args.mainConnectionID);return {amError:'E_OK'};
            }
            if(name==='playFile'){
                assert.strictEqual(desc.serviceId,0xB042);assert(fs.existsSync(args.path));
                assert(!args.path.endsWith('.part'),'never ask BMW to play a file still downloading');
                if(s.rejectFlac&&args.path.endsWith('.flac'))return {EntError:'NOT_SUPPORTED'};
                s.path=args.path;s.state='PLAYER_STATE_PLAY';s.time=0;s.total=durations.get(args.path)||(fs.readFileSync(args.path,'utf8').endsWith(' 2')?130000:120000);
                return {EntError:'OK'};
            }
            if(name==='setTime'){if(!s.ignoreSeek)s.time=args.newTimeElapsed;return {EntError:'OK'};}
            if(name==='sendButtonEvent'){assert.strictEqual(args.button,'STOP');s.state='PLAYER_STATE_STOP';s.path='';return {EntError:'OK'};}
            throw new Error('unexpected call '+name);
        }
    })};
    const backend=async(method,args)=>{
        if(method==='download'){
            assert(!s.offline,'cold offline playback cannot download');calls.push(['download-begin',args.id]);
            if(s.downloadGate)await s.downloadGate.promise;
            const bytes=Buffer.from('ID3 complete native fixture '+args.id);fs.writeFileSync(args.path,bytes);
            const durationMs=args.id==='2'?130000:120000;durations.set(args.path,durationMs);calls.push(['download-complete',args.id]);
            return {bytes:bytes.length,durationMs,source:{codec:'mp3',quality:'nq',requestedQuality:'nq'}};
        }
        if(method==='segment'){
            fs.copyFileSync(args.source,args.path);const total=durations.get(args.source)||120000;durations.set(args.path,total-args.ms);
            return {durationMs:total-args.ms,totalMs:total,targetMs:args.ms,offsetMs:args.ms,prerollMs:0,frameMs:26.2};
        }
        throw new Error('unexpected native backend method '+method);
    };
    const service=create(Object.assign({root,engine:'native',noSetuid:true,audioOptions:options,backend,emit:e=>events.push(e),log:()=>{}},extra||{}));
    return {service,calls,events,s,route,durations};
}
function foreign(f,id,file){
    f.s.rows=f.s.rows.filter(row=>row.sourceID!==f.route.sourceID);
    f.s.rows.push(Object.assign({mainConnectionID:id,connectionState:'CS_CONNECTED'},f.route));
    f.s.path=file;f.s.state='PLAYER_STATE_PLAY';
}
module.exports={harness,root,foreign};
if(require.main===module)(async()=>{
    fixture=await harness();app=fixture.service;const f=fixture;
    assert(!require.cache[require.resolve('../service/pcm_audio')],'native production does not load the PCM backend');
    assert.strictEqual(app.hello().audioEngine,'native');assert.deepStrictEqual(app.hello().availableQualities,['nq','lossless']);
    assert.strictEqual(app.player.audio.child,undefined,'no PCM/ALSA child exists');
    foreign(f,70,'/peer/ridetube.m4a');
    assert(!f.calls.some(c=>c[0]==='disconnect'),'service startup never sweeps other applications');
    f.s.downloadGate=gate();const play=app.handle({cmd:'play',items:[one,two],index:0});
    await until(()=>f.calls.some(c=>c[0]==='download-begin'));
    assert(!f.calls.some(c=>c[0]==='playFile'||c[0]==='disconnect'),'download completes before channel takeover and playFile');
    f.s.downloadGate.resolve();f.s.downloadGate=null;await play;
    assert.strictEqual(app.player.state,'playing',JSON.stringify(f.events.filter(e=>e.ev==='error')));
    const complete=f.calls.findIndex(c=>c[0]==='download-complete'),disconnect=f.calls.findIndex(c=>c[0]==='disconnect'),file=f.calls.findIndex(c=>c[0]==='playFile');
    assert(complete<disconnect&&disconnect<file);assert.strictEqual(f.calls[disconnect][1].mainConnectionID,70);
    assert(f.s.rows.some(row=>row.mainConnectionID===41),'the radio/other source remains connected');
    await until(()=>app.warmCache.has('2','nq'));
    await until(()=>app.player.audio.confirmed);
    const channel=app.player.audio.connId, row=f.s.rows.find(r=>r.mainConnectionID===channel);
    const generation=app.player.gen, opened=f.calls.filter(c=>c[0]==='playFile').length;
    f.s.state='PLAYER_STATE_PAUSE';
    for(const state of ['CS_SUSPENDED',1,'CS_CONNECTING',5]){
        row.connectionState=state;
        await app.player.audio.checkOwnership();
        assert.strictEqual(app.player.audio.connId,channel,'physical pause retains the established channel');
    }
    row.connectionState='CS_CONNECTED';f.s.state='PLAYER_STATE_PLAY';
    await app.player.audio.checkOwnership();
    const resumed=app.player.nativeClock.elapsed+800;
    app.player.onTime({elapsed:resumed,total:f.s.total});
    assert.strictEqual(app.player.elapsed,resumed,'slider follows the resumed decoder');
    assert.strictEqual(app.player.gen,generation);
    assert.strictEqual(f.calls.filter(c=>c[0]==='playFile').length,opened);
    app.player.elapsed=119950;f.s.time=119950;f.s.state='PLAYER_STATE_STOP';f.s.path='';
    await app.player.onState('PLAYER_STATE_STOP');await until(()=>app.player.index===1&&app.player.state==='playing');
    assert.strictEqual(f.calls.filter(c=>c[0]==='download-begin'&&c[1]==='2').length,1,'prepared next track is reused');
    const index=app.player.index,position=app.player.elapsed,before=f.calls.length;
    foreign(f,88,'/peer/vdrive.m4a');await app.player.audio.checkOwnership();await app.player.chain;
    assert.strictEqual(app.player.state,'paused');assert.strictEqual(app.player.index,index);assert.strictEqual(app.player.elapsed,position);
    assert(!f.calls.slice(before).some(c=>['disconnect','playFile','sendButtonEvent'].indexOf(c[0])>=0),'loss yields without controlling the new player');
    assert(f.s.rows.some(row=>row.mainConnectionID===88));
    await app.handle({cmd:'resume'});assert.strictEqual(app.player.state,'playing');
    assert(f.calls.slice(before).some(c=>c[0]==='disconnect'&&c[1].mainConnectionID===88),'only a new explicit resume retakes the channel');
    const sameId=app.player.audio.connId,sameAt=f.calls.length;
    f.s.path='/peer/new-file-same-route.m4a';await app.player.audio.checkOwnership();await app.player.chain;
    assert.strictEqual(app.player.state,'paused');assert(f.s.rows.some(row=>row.mainConnectionID===sameId));
    assert(!f.calls.slice(sameAt).some(c=>c[0]==='disconnect'||c[0]==='sendButtonEvent'),'a changed file on the same connection belongs to the new player');
    await app.handle({cmd:'resume'});assert.strictEqual(app.player.state,'playing');
    let acknowledgement=false;f.s.disconnectGate=gate();
    const release=app.handle({cmd:'stop'},e=>{if(e.ev==='state'&&e.state==='idle')acknowledgement=true;},false);
    await until(()=>f.calls[f.calls.length-1][0]==='disconnect');
    assert.strictEqual(acknowledgement,false,'do not acknowledge before native disconnect completes');
    f.s.disconnectGate.resolve();f.s.disconnectGate=null;await release;
    assert(acknowledgement);assert.strictEqual(app.player.state,'paused');assert.strictEqual(app.player.index,index);
    assert(!f.s.rows.some(row=>row.sourceID===f.route.sourceID));
    await app.close();app=null;
    fixture=await harness();app=fixture.service;fixture.s.offline=true;
    await app.handle({cmd:'offline_configure',mode:'offline'});
    await app.handle({cmd:'play',items:[one,two],index:0});assert.strictEqual(app.player.state,'playing');
    await app.handle({cmd:'queue_play',index:1});assert.strictEqual(app.player.state,'playing');
    assert(!fixture.calls.some(c=>c[0]==='download-begin'),'both tracks survive a cold restart in the persistent cache');
    await app.close();app=null;
    fixture=await harness({noPath:true});app=fixture.service;
    await app.handle({cmd:'play',items:[one],index:0});assert.strictEqual(app.player.state,'playing');
    await until(()=>app.player.audio.confirmed);
    const unknownAt=fixture.calls.length;fixture.s.path='/peer/no-path-getter.m4a';fixture.s.total=180000;
    await app.player.audio.checkOwnership();await app.player.chain;
    assert.strictEqual(app.player.state,'paused','a changed native clock also yields on firmware without a path getter');
    assert(!fixture.calls.slice(unknownAt).some(c=>c[0]==='disconnect'||c[0]==='sendButtonEvent'),'an unidentifiable shared file is left alone');
    await app.close();app=null;
    console.log('PASS: production native player without PCM backend, full-file gate, scoped explicit takeover, prefetch, natural EOF, pause on route/file loss, no automatic reacquire, acknowledged release and cold offline cache; HOST fixtures only');
})().catch(error=>{console.error(error.stack);if(fixture)console.error(JSON.stringify({player:fixture.service.player.snapshot(),errors:fixture.events.filter(e=>e.ev==='error'),calls:fixture.calls.slice(-15)}));process.exitCode=1;})
    .then(async()=>{if(app)await app.close();U.remove(root);});
