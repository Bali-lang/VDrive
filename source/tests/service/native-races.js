'use strict';
// Independent audit regressions. The FD witness is modeled here; the separate
// native-selection and seek-open suites use a real mediaengine process/FD.
const assert=require('assert'),path=require('path');
const service=process.env.TEST_SERVICE || path.resolve(__dirname,'../../service');
const {NativePlaylist,itemId}=require(path.join(service,'native_playlist'));
const ident=require(path.join(service,'audio_identity')),idle=require(path.join(service,'idle_route'));
const {BackgroundButtons}=require(path.join(service,'background_buttons'));
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const rows=['AAAAAAAAAAA','BBBBBBBBBBB','CCCCCCCCCCC'].map((id,pos)=>({id,native:id,pos}));
const routes=[{mainConnectionID:4,sourceID:1046,sinkID:1024,connectionState:'CS_CONNECTED'}];
function context(){
    const grant={seen:true,id:4,lastPlayingFile:'/private/A',revision:1},mp={};
    const a={mp,connId:4,activeFile:'/private/A',opened:{file:'/private/A'},firstOpenAck:{file:'/private/A',at:Date.now()},
        grant,cc:{getValue:async()=>routes},activeMarker:'VK-Ride-0123456789abcdef0123456789abcdef'};
    const cur={id:rows[0].id,rect:'1280x720'},d={opts:{nativeGrant:grant,routeRevision:1,routeNotifications:true},
        cur,gen:7,queue:rows.map(x=>x.id),queueIndex:0,log(){},play(id){this.played=id;},
        backgroundButtons:{revision:0,selected:async()=>({serviceOnly:true,revision:0})}};
    d.backgroundButtons.handle=()=>({mp,cc:a.cc,id:4,file:a.activeFile,opened:a.opened,grant,marker:a.activeMarker});
    const p=new NativePlaylist(d),s=p.player(mp);s.attached=true;
    s.receipt={state:s,audio:a,cur,gen:d.gen,grant,rows,queueIndex:0,at:Date.now()-1,sourceRevision:0,routeRevision:1};
    let id=Buffer.from(rows[0].native),pos=0;
    const fields={currentItemPath:[{name:a.activeFile}],currentItemMetadata:[],playerState:'PLAYER_STATE_PLAY',
        currentItemTime:{elapsed:3200,total:32000}};
    mp.getValue=async k=>k==='currentItemId'?id:k==='currentItemPosition'?{position:pos,totalNumber:3}:fields[k];
    const x={a,mp,d,p,s,grant,c:s.receipt,fields,set(v,n){id=Buffer.from(v);pos=n;}};
    x.event=(v,n)=>{x.set(v,n);p.notice(mp,'currentItemId',Buffer.from(v));};return x;
}
async function rapid(){
    const x=context();x.event(rows[1].native,1);await wait(75);x.event(rows[2].native,2);await wait(400);
    assert.strictEqual(x.d.played,rows[2].id);assert(!x.p.pending);
    console.log('PASS rapid HUD B -> C commits C');
}
async function staleStop(){
    const x=context(),seen=[];let started,finish;
    const signal=new Promise(r=>{started=r;}),read=x.mp.getValue;
    x.mp.getValue=k=>k==='playerState'?new Promise(r=>{finish=r;started();}):read(k);
    x.p.defer(x.a,'stop','PLAYER_STATE_STOP',()=>seen.push(x.d.gen));
    const keep=setTimeout(()=>{},3000);await signal;
    x.d.gen++;x.d.cur={id:rows[2].id};x.a.activeFile='/private/C';x.a.opened={file:'/private/C'};
    finish('PLAYER_STATE_STOP');await wait(20);clearTimeout(keep);assert.deepStrictEqual(seen,[]);
    console.log('PASS delayed old STOP cannot affect a new generation');
}
async function calibration(){
    const x=context();x.s.positionBase=0;x.c.baselineForFile='/private/A';
    x.c.baselineId=Buffer.from('/private/A').toString('hex');x.c.baselineOpened=x.a.opened;x.c.baselineAck=x.a.firstOpenAck;
    x.a.activeFile='/private/B';x.a.opened={file:'/private/B'};x.a.firstOpenAck={file:'/private/B',at:Date.now()};
    x.set('/private/A',2);assert.strictEqual(await x.p.chosen(x.c),null);
    const q=context();q.set('foreign://stale-playlist',0);q.p.notePlaying(q.a);await wait(10);
    assert(!q.c.baselineId);q.event('foreign://stale-playlist',2);await wait(200);assert(!q.d.played);
    const y=context();y.set(y.a.activeFile,1);y.p.notePlaying(y.a);await wait(10);assert.strictEqual(y.s.positionBase,1);
    y.set(y.a.activeFile,3);y.p.notice(y.mp,'currentItemPosition',{position:3,totalNumber:3});await wait(300);
    assert.strictEqual(y.d.played,rows[2].id);
    console.log('PASS fallback binds pin, stamp, ACK and known ID, including one-based firmware');
}
async function stoppedProof(){
    const x=context(),b=x.d.backgroundButtons=new BackgroundButtons(x.d),client=x.d.client={};
    x.d.cur.gen=7;let state='PLAYER_STATE_STOP',buttons=[];
    const h={grant:x.grant,file:'/private/A',opened:x.a.opened,id:4,routeRevision:1,client,sourceRevision:0,
        samePlayback:true,foreground:true,viewEpoch:0,cc:x.a.cc,
        mp:{getValue:async k=>({currentItemPath:[{name:'/private/A'}],currentItemMetadata:[],
            playerState:state,currentItemTime:{elapsed:0,total:1}}[k]),callMethod:async(k,q)=>{
            buttons.push(q.button);state='PLAYER_STATE_STOP';return {EntError:'OK'};}}};
    assert(await idle.heldPlayback(x.d.opts,h,()=>true));b.transfer=h;state='PLAYER_STATE_PLAY';
    assert(await b.stopHeld(h,()=>true));assert.strictEqual(state,'PLAYER_STATE_STOP');assert.deepStrictEqual(buttons,['STOP']);
    const y=context();y.fields.currentItemPath=[{name:'/private'}];
    y.fields.currentItemMetadata=[{key:'DESCRIPTION',value:{stringValue:y.a.activeMarker}}];
    y.fields.playerState='PLAYER_STATE_STOP';y.fields.currentItemTime={elapsed:0,total:1};
    const held=Object.assign(y.d.backgroundButtons.handle(),{samePlayback:true,seekItem:y.d.cur.id,routeRevision:1,stopObserved:true});
    y.d.opts.stoppedAudioHolder=held;assert(await idle.heldPlayback(y.d.opts,held,()=>true));
    idle.observe(y.d.opts,'playerState','PLAYER_STATE_PLAY');if(held.stateCheck)await held.stateCheck;assert(!held.cancelled);
    console.log('PASS fresh stop proof clears stale STOP flag; folder plus marker handles a queued PLAY echo');
}
async function foreignSources(){
    for(const kind of ['gui','front','partial-front','file-changed']){
        const x=context();let queried=0,front=0;x.d.client={};x.d.opts.frontWatch={ready:true,revision:10};
        x.d.backgroundButtons.selected=async()=>{
            queried++;
            if(kind==='file-changed')x.fields.currentItemPath=[{name:'/foreign.mp3'}];
            return kind==='gui'?{foreign:true,revision:0}:{unavailable:true,revision:0};
        };
        x.d.opts.frontProxy=Promise.resolve({isAvailable:async()=>true,getValue:async k=>{
            front++;if(kind==='partial-front' && k==='trackProgress')throw Error('unavailable');
            const id=kind==='file-changed'?0:11;return k==='menu'?{sink:'FRONT',selectedEntryId:id}:{sink:'FRONT',menuEntry:id};}});
        x.event(rows[2].native,2);
        const pending=x.p.pending;assert(pending,'selection probe started: '+kind);
        await pending.done;
        assert(!x.d.played,kind);assert(queried>0);if(kind!=='gui')assert(front>0);
    }
    const high=Buffer.from(rows[1].native);high[0]|=128;assert.strictEqual(itemId(high),null);
    console.log('PASS fresh GUI/FRONT veto, partial getter errors, physical recheck and raw-byte ID validation');
}
async function concurrent(){
    for(const kind of ['gui-choice','switching','button-checking','current-row']){
        const x=context();x.d.itemChoice={name:'A'};let started,release;
        const signal=new Promise(r=>{started=r;});
        x.a.cc.getValue=async()=>{started();await new Promise(r=>{release=r;});return routes;};
        x.event(rows[1].native,1);await signal;
        if(kind==='gui-choice')x.d.itemChoice={name:'C'};
        if(kind==='switching')x.d.switching=true;
        if(kind==='button-checking')x.d.backgroundButtons.checking=true;
        if(kind==='current-row')x.event(rows[0].native,0);
        release();await wait(200);assert(!x.d.played,kind);
    }
    console.log('PASS pending selection cancels on GUI choice, switching, buttons or return to current row');
}
async function lateErrors(){
    for(const mode of ['moving','coarse','stopped','no-fd','outside-window','frozen']){
        const x=context();x.c.nativeHandoff=mode!=='outside-window';
        const begin=Date.now(),read=x.mp.getValue;let replayed=false;
        x.mp.getValue=async k=>k==='currentItemTime'?{elapsed:mode==='frozen'?800:
            mode==='coarse'?800+Math.floor((Date.now()-begin)/1000)*1000:Date.now()-begin+800,total:32000}:read(k);
        if(mode==='stopped')x.fields.playerState='PLAYER_STATE_STOP';ident.engineHasFile=()=>mode!=='no-fd';
        x.p.defer(x.a,'error',{event:'ITEM_UNPLAYABLE'},()=>{replayed=true;});
        await wait(['coarse','frozen'].includes(mode)?2600:500);
        assert.strictEqual(replayed,!['moving','coarse'].includes(mode),mode);
    }
    console.log('PASS late error needs fresh handoff, physical FD and progress; coarse clocks work and real errors remain');
}
(async()=>{
    const save=ident.engineHasFile;ident.engineHasFile=()=>true;
    try{await rapid();await staleStop();await calibration();await stoppedProof();await foreignSources();await concurrent();await lateErrors();}
    finally{ident.engineHasFile=save;}
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
