'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),os=require('os'),cp=require('child_process');
const {BackgroundButtons}=require('../../service/background_buttons');
const front=require('../../service/front_playback');
const stamp=require('../../service/audio_identity').fileStamp;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const cache=fs.mkdtempSync(path.join(os.tmpdir(),'front-buttons-')),ids=['AAAAAAAAAAA','BBBBBBBBBBB'];
const files=ids.map(id=>{const dir=path.join(cache,id);fs.mkdirSync(dir);const f=path.join(dir,'audio.m4a');fs.writeFileSync(f,'test');return f;});
const engine=cp.spawn('python3',['-Ic','import ctypes,sys;ctypes.CDLL(None).prctl(15,b"mediaengine",0,0,0);fds=[open(n,"rb") for n in sys.argv[1:]];print("ready",flush=True);sys.stdin.readline()'].concat(files));
async function run(){
    await new Promise((ok,fail)=>{engine.stdout.once('data',ok);engine.once('error',fail);});
    const row={mainConnectionID:37,sourceID:1046,sinkID:1024,connectionState:'CS_CONNECTED'};
    const speaker={mainConnectionID:1,sourceID:129,sinkID:387,connectionState:'CS_CONNECTED'};
    let selected='0',file=files[0],started=Date.now()-2425,frozen=false,foreign=false,clockDelta=0;
    let t0=0;const times=[],confirmed=[];
    const records=[],rect='1920x720',grant={id:37},cacheDir=cache,rows=[speaker,row];
    const elapsed=()=>Date.now()-started;
    const meta=()=>[{key:'ARTIST',value:{stringValue:'test artist'}}];
    const mp={getValue:async k=>{
        if(k==='currentItemTime')return {elapsed:elapsed(),total:195651};
        if(k==='currentItemPath')return [{name:file}];
        if(k==='currentItemMetadata')return meta();
        if(k==='playerState')return 'PLAYER_STATE_PLAY';
    },callMethod:async(k,r)=>{assert.strictEqual(k,'playFile');records.push(r.path);times.push(Date.now()-t0);file=r.path;started=Date.now();return {EntError:'OK'};}};
    const notices={};
    const hmi={isAvailable:()=>true,subscribe:async s=>{notices[s.name]=s.onReceive;},subscribeToAvailability:async f=>f(true),getValue:async k=>{
        if(k==='menu')return {sink:'FRONT',selectedEntryId:selected};
        if(k==='playerMetadata')return {sink:'FRONT',menuEntry:selected,trackId:'0',firstLineType:'ARTIST',firstLineText:foreign?'other':'test artist'};
        return {sink:'FRONT',menuEntry:selected,trackId:'0',elapsed:String(frozen?3:Math.round(elapsed()/1000)),total:String(195+clockDelta),hasProgress:true};
    }};
    const cc={getValue:async()=>rows},audio={mp,cc,grant,connId:37,activeFile:file,opened:stamp(file)};
    const d={client:null,opts:{cacheDir,nativeGrant:grant,frontProxy:hmi},gen:1,cur:{id:ids[0],rect,dir:path.dirname(file)},
        queue:ids,queueIndex:0,state:'playing',audio,log:()=>{},audioMarker:()=>null,videoOn:false};
    if(front.watch)d.opts.frontWatch=await front.watch(hmi);
    const b=new BackgroundButtons(d);b.routeUpdate(rows);
    d.play=async(id,r,fill,at,qual,a,c,q,ix,h)=>{
        assert.strictEqual(r,rect);assert.strictEqual(d.videoOn,false);
        d.cur={id,rect:r,dir:path.dirname(files[ix])};d.queueIndex=ix;d.gen++;
        await b.open(h,audio,files[ix],()=>true);
    };
    let notify;
    await front.listenCenter({getValue:async()=>'SIGNAL_UNGUELTIG',subscribe:async spec=>{notify=spec.onReceive;}},x=>b.center(x));
    for(const [i,cmd] of ['RECHTS','LINKS'].entries()){
        for(let j=0;j<3;j++){if(b.warm)b.warm();await sleep(650);}
        t0=Date.now();
        const v={statusPushButtonSkip:'TASTE_SKIP_MINUS_'+cmd+'_BETAETIGT'};
        notify(v);notify(v);notify('KEINE_AKTION');
        const until=Date.now()+16000;
        while(b.checking && Date.now()<until)await sleep(30);
        confirmed.push(Date.now()-t0);
        assert.deepStrictEqual(records,files.slice().reverse().slice(0,i+1));
        assert.strictEqual(audio.activeFile,files[1-i]);
    }
    async function blocked(){
        const count=records.length;
        await b.press({direction:'next',id:d.cur.id,generation:d.gen});
        assert.strictEqual(records.length,count);
    }
    console.log('button timing ms '+JSON.stringify({playFile:times,verified:confirmed}));
    if(b.warm)assert(times.every(t=>t<480),'a fresh still-matching FRONT sample accepts the press without a second display tick');
    selected='20268';await blocked(); // FRONT selected the radio.
    selected='0';foreign=true;await blocked();foreign=false;
    clockDelta=82;await blocked();clockDelta=0;
    frozen=true;await blocked();frozen=false;
    rows.push({mainConnectionID:38,sourceID:266,sinkID:1,connectionState:'CS_CONNECTED'});b.routeUpdate(rows);await blocked();
    console.log('PASS CenterStack HOME with disconnected UI, NEXT/PREV once each, native playFile confirmed with open FD and advancing FRONT clock; foreign selection, foreign artist, duration, frozen clock and CarPlay rejected');
}
run().catch(e=>{console.error(e);process.exitCode=1;}).then(()=>{engine.stdin.end();for(const f of files){fs.unlinkSync(f);fs.rmdirSync(path.dirname(f));}fs.rmdirSync(cache);});
