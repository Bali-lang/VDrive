'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),os=require('os');
const service=process.env.TEST_SERVICE || path.resolve(__dirname,'../../service');
const {Diagnostics}=require(path.join(service,'diagnostics')),core=require(path.join(service,'player_core'));
const ui=require('../test_ui'),wait=ms=>new Promise(r=>setTimeout(r,ms));
function setup(){
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'vdrive-app-debug-'));
    fs.mkdirSync(path.join(root,'state'));fs.mkdirSync(path.join(root,'log'));
    const d=new core.Daemon({stateDir:path.join(root,'state'),logDir:path.join(root,'log'),cacheDir:path.join(root,'cache'),
        ytRequest:async()=>({}),log(){}}),events=[],calls=[];
    d.gen=3;d.cur={id:'AAAAAAAAAAA',title:'PRIVATE TITLE',gen:3};d.queue=['AAAAAAAAAAA','BBBBBBBBBBB'];d.queueIndex=0;
    d.client={write(line){events.push(JSON.parse(line));}};
    d.audio.connId=4;d.audio.grant={id:4,seen:true,revoked:false};d.opts.nativeGrant=d.audio.grant;
    d.audio.activeFile='/var/opt/maga-vkvideo-d/cache/private/audio.m4a';d.audio.requestedFile=d.audio.activeFile;
    d.audio.mp={getValue:async k=>({playerState:'PLAYER_STATE_STOP',currentItemTime:{elapsed:2827,total:699302},
        currentItemPath:[],currentItemMetadata:[],currentItemId:Buffer.from('AAAAAAAAAAA'),
        currentItemPosition:{position:1,totalNumber:3}}[k]),callMethod:async(k,q)=>{calls.push(k);return {EntError:'OK'};},
        subscribe:async()=>{}};
    d.audio.cc={getValue:async()=>[{mainConnectionID:8,sourceID:1046,sinkID:1024,connectionState:'CS_CONNECTING'}],
        callMethod:async(k,q)=>{calls.push(k);return {amError:'E_OK'};}};
    d.diagnostics.instrument(d.audio.mp,'MediaPlayer');d.diagnostics.instrument(d.audio.cc,'CommandControl');
    return {root,d,events,calls,close(){d.account.close();require('child_process').execFileSync('rm',['-rf','--',root]);}};
}
async function pending(x){for(let i=0;i<4;i++)await Promise.all(Array.from(x.d.diagnostics.pending));}
async function generic(){
    const x=setup(),d=x.d;
    try{
        for(const event of [
            {ev:'feed',requestId:31,error:'Каталог недоступен'},
            {ev:'auth',state:'error',error:'Вход недоступен'},
            {ev:'cache_status',error:'Очистка не завершена'},
            {ev:'remote',error:'Remote failed'},
            {ev:'error',msg:'internal error: failure'}
        ])d.emit(event);
        await pending(x);
        const emitted=x.events.filter(e=>e.diagnostic && e.ev!=='diagnostic_update');
        assert.deepStrictEqual(emitted.map(e=>e.code),['D_CATALOG','D_AUTH','D_CACHE','D_REMOTE','D_INTERNAL']);
        assert.strictEqual(emitted[0].requestId,31);
        assert(d.diagnostics.list().every(r=>r.details.includes('Ожидаемый маршрут: 4')));
        assert(d.diagnostics.list()[0].details.includes('8: 1046→1024 CS_CONNECTING'));
        assert.deepStrictEqual(x.calls,[],'automatic diagnostics must not send control methods');
        const restored=new Diagnostics(d,'test');assert(restored.list().length>=5);
        assert(restored.list().some(r=>r.code==='D_CATALOG'),'history survives a service recorder restart');
        console.log('PASS common catalog/auth/cache/remote/internal errors, native reads, preserved request correlation and persisted history');
    }finally{x.close();}
}
async function playback(){
    const x=setup(),d=x.d;
    try{
        d.audio.release=async()=>{
            const saved=JSON.parse(fs.readFileSync(path.join(d.opts.stateDir,'diagnostics-last.json')));
            assert.strictEqual(saved.code,'D_ROUTE_BUSY');assert.strictEqual(saved.snapshot.routes.value.rows[0].state,'CS_CONNECTING');
            assert.strictEqual(saved.context.expectedRoute,4);
        };
        d.stopFetch=async()=>{};d.killYtdec=()=>{};
        const secret='Аудиомаршрут BMW ещё занят https://secret.invalid/item?access_token=TOKEN password=SECRET AAAAAAAAAAA PRIVATE TITLE /home/user/private';
        await d.failPlayback(secret);
        const e=x.events.find(e=>e.ev==='error');assert.strictEqual(e.code,'D_ROUTE_BUSY');
        assert(e.details.includes('Маршруты BMW: 8: 1046→1024 CS_CONNECTING'));
        const data=fs.readFileSync(path.join(d.opts.logDir,'diagnostics.jsonl'),'utf8');
        for(const value of ['secret.invalid','TOKEN','SECRET','AAAAAAAAAAA','PRIVATE TITLE','/home/user/private'])assert(!data.includes(value),value);
        assert.deepStrictEqual(x.calls,[]);console.log('PASS playback failure snapshots before cleanup and redacts media/credentials/URLs/paths');
    }finally{x.close();}
}
async function staleAndTimeout(){
    for(const variant of ['generation','intent']){
        const x=setup(),d=x.d;let release,started;
        const gate=new Promise(r=>{started=r;});
        d.audio.mp.getValue=async k=>{if(k==='playerState'){started();await new Promise(r=>{release=r;});}return null;};
        let releases=0;d.audio.release=async()=>{releases++;};d.killYtdec=()=>{};d.stopFetch=async()=>{};
        const work=d.failPlayback('Unexpected failure');await gate;
        if(variant==='generation'){d.gen++;d.cur={id:'BBBBBBBBBBB'};}else d.itemChoice={native:true};
        release();await work;assert.strictEqual(releases,0);assert(!x.events.some(e=>e.ev==='error'));
        x.close();
    }
    const x=setup(),d=x.d;
    try{
        d.audio.mp.getValue=async()=>new Promise(()=>{});
        const start=Date.now(),r=await d.diagnostics.playback('timeout',null,()=>true);
        assert(Date.now()-start<1300);assert(r.details.includes('"timeout":true'));
        console.log('PASS diagnostic read deadlines and cancellation prevent old failures from stopping a new generation or file');
    }finally{x.close();}
}
async function proxyContract(){
    const x=setup();try{
        const failure=new Error('native rejected'),value=Buffer.from('unchanged'),calls=[],received=[];
        let callback;
        const p={getValue(){return Promise.resolve(value);},callMethod(name){calls.push(name);return Promise.reject(failure);},
            subscribe(spec){callback=spec.onReceive;return Promise.resolve('subscription');}};
        x.d.diagnostics.instrument(p,'MediaPlayer');
        assert.strictEqual(await p.getValue('currentItemId'),value);
        let caught;try{await p.callMethod('playFile',{path:'/private/file'});}catch(e){caught=e;}
        assert.strictEqual(caught,failure);
        await p.subscribe({name:'currentItemId',onReceive(v){received.push(v);}});callback(value);
        assert.strictEqual(received[0],value);assert.deepStrictEqual(calls,['playFile']);
        assert(x.d.diagnostics.events.some(e=>e.kind==='rpc-result' && !e.data.ok));
        console.log('PASS tracing preserves original SOME/IP values, exception objects and callback arguments');
    }finally{x.close();}
}
async function failureIsolation(){
    const x=setup(),d=x.d;let open,finish;
    const gate=new Promise(r=>{open=r;});
    d.ticking=true;d.restart={pending:true};let killed=0,released=0;
    d.killYtdec=()=>{killed++;};d.stopFetch=async()=>{};d.audio.release=async()=>{released++;};
    d.audio.mp.getValue=async k=>{if(k==='playerState'){open();await new Promise(r=>{finish=r;});}return null;};
    try{
        const before=d.gen,work=d.failPlayback('terminal failure');await gate;
        assert.strictEqual(d.gen,before+1);assert.strictEqual(d.ticking,false);assert.strictEqual(d.restart,null);assert.strictEqual(killed,1);
        finish();await work;assert.strictEqual(released,1);
        d.diagnostics.beginPlayback=()=>{throw new Error('recorder unavailable');};
        await d.failPlayback('another failure');assert.strictEqual(released,2,'recorder exceptions must not bypass cleanup');
        assert.strictEqual(d.state,'error');
        console.log('PASS terminal cancellation precedes diagnostic reads and recorder exceptions cannot skip audio release');
    }finally{x.close();}
}
async function lateNativeReply(){
    for(const retirement of [false,true]){
    const x=setup(),d=x.d,a=d.audio;let connectReady,connectReply,probeReady,probeReply;
    let routeConnected=false;
    const connected=new Promise(r=>{connectReady=r;}),probing=new Promise(r=>{probeReady=r;});
    a.connId=null;a.activeFile=null;a.requestedFile=null;a.grant=null;d.opts.nativeGrant=null;
    a.init=async()=>{};a.waitAvailable=async()=>{};d.opts.retireNativeAudio=retirement;d.opts.routeNotifications=retirement;
    a.cc.getValue=async()=>routeConnected?[{mainConnectionID:77,sourceID:1046,sinkID:1024,connectionState:'CS_CONNECTED'}]:[];
    a.cc.callMethod=async(name,args)=>{
        x.calls.push([name,args.mainConnectionID]);
        if(name==='connect'){connectReady();await new Promise(r=>{connectReply=r;});routeConnected=true;return {amError:'E_OK',mainConnectionID:77};}
        if(name==='disconnect')routeConnected=false;
        return {amError:'E_OK'};
    };
    a.mp.getValue=async k=>{if(k==='playerState'){probeReady();await new Promise(r=>{probeReply=r;});}return null;};
    d.stopFetch=async()=>{};d.killYtdec=()=>{};
    try{
        const gen=d.gen,playing=a.play('/never-opened.m4a',()=>d.gen===gen);await connected;
        const failing=d.failPlayback('terminal while native connect waits');await probing;
        connectReply();await playing;assert.strictEqual(a.connId,77,'a late native acknowledgement still assigns the cancelled route');
        probeReply();await failing;
        assert(x.calls.some(x=>x[0]==='disconnect' && x[1]===77),'actual release must clean up the late acquired own route');
        assert.strictEqual(a.connId,null);assert.strictEqual(d.state,'error');assert(x.events.some(e=>e.ev==='error'));
        console.log('PASS actual delayed connect acknowledgement cannot bypass fatal cleanup (retirement='+retirement+')');
    }finally{x.close();}
    }
}
async function privacyAndCorrelation(){
    const x=setup(),d=x.d,diag=d.diagnostics;
    try{
        for(const input of ['{"password":"one two"}','Authorization: Basic dTpw','password="quoted with spaces"','password=one two','password="one two',
            '{"access_token":"access token with spaces"}','Cookie: private=private-value; other=secret-value']){
            const clean=diag.clean(input);
            for(const secret of ['one','two','dTpw','quoted','spaces','access token','private-value','secret-value'])assert(!clean.includes(secret),input+' => '+clean);
        }
        const title=d.cur.title;d.cur.title='password';
        assert(!/one|two/.test(diag.clean('{"password":"one two"}')),'a media title must never disable credential-field masking');d.cur.title=title;
        d.emit({ev:'feed',which:'home',requestId:101,error:'same error'});d.emit({ev:'feed',which:'music',requestId:102,error:'same error'});
        const errors=x.events.filter(e=>e.ev==='feed');assert.notStrictEqual(errors[0].ref,errors[1].ref);
        const records=Array.from(diag.reports.values());
        assert(records.some(r=>r.operation.requestId===101 && r.operation.category==='home'));
        assert(records.some(r=>r.operation.requestId===102 && r.operation.category==='music'));
        const p={callMethod:async()=>({amError:'E_OK',mainConnectionID:77})};diag.instrument(p,'CommandControl');
        const reply=await p.callMethod('connect',{sourceID:1046,sinkID:1024});assert.strictEqual(reply.mainConnectionID,77);
        const result=diag.events.filter(e=>e.kind==='rpc-result').slice(-1)[0],dispatch=diag.events.find(e=>e.kind==='rpc' && e.data.callId===result.data.callId);
        assert(dispatch);assert.strictEqual(result.data.returnedRoute,77);assert.strictEqual(result.data.amError,'E_OK');
        for(let i=0;i<200;i++)diag.observe('MediaPlayer','currentItemMetadata',[],d.audio);
        const record=diag.make('retention','test');assert(record.trace.some(e=>e.id===result.id),'critical connect result survives polling noise');
        const many=Array.from({length:30},(_,i)=>({mainConnectionID:i,sourceID:1046,sinkID:1024,connectionState:'CS_CONNECTED'}));
        d.audio.connId=29;const routes=diag.value('listOfMainConnections',many,d.audio);
        assert(routes.truncated && routes.total===30 && routes.rows.some(r=>r.id===29));
        await pending(x);console.log('PASS quoted/header credential redaction, distinct operations, correlated native results and bounded evidence retention');
    }finally{x.close();}
}
async function contextAndUnavailable(){
    const x=setup(),d=x.d,diag=d.diagnostics;let started,finish;
    const gate=new Promise(r=>{started=r;});
    d.audio.mp={getValue:async k=>{if(k==='playerState'){started();await new Promise(r=>{finish=r;});}return k==='playerState'?'PLAYER_STATE_PLAY':null;}};
    diag.instrument(d.audio.mp,'MediaPlayer');
    try{
        const work=diag.playback('check contexts',null,()=>true);await gate;
        d.opts.routeRevision=(d.opts.routeRevision || 0)+1;d.audio.grant.revoked=true;finish();await work;
        const r=Array.from(diag.reports.values()).slice(-1)[0];assert(r.snapshot.contextChanged);
        assert(r.snapshot.playerState.ok && !r.snapshot.playerState.sameContext,'retain incompatible observation, label it explicitly');
        assert(!diag.cache['MediaPlayer.playerState'],'reply from obsolete route token must not populate native cache');
        assert(r.snapshot['front.menu'].reason.includes('unavailable'));
        assert(JSON.parse(fs.readFileSync(path.join(d.opts.stateDir,'diagnostics-last.json'))).snapshot.contextChanged);
        console.log('PASS route/revocation fences, retained context-changed snapshots and explicit missing FRONT checks');
    }finally{x.close();}
}
async function hudRace(){
    const x=setup(),d=x.d,a=d.audio,p=d.nativePlaylist;
    const rows=['AAAAAAAAAAA','BBBBBBBBBBB','CCCCCCCCCCC'].map((id,pos)=>({id,native:id,pos}));
    d.queue=rows.map(r=>r.id);d.play=()=>{d.played=true;};
    a.opened={dev:1,ino:1};a.firstOpenAck={file:a.activeFile,at:Date.now()};
    const state=p.player(a.mp);state.attached=true;
    state.receipt={state,audio:a,cur:d.cur,gen:d.gen,grant:a.grant,rows,queueIndex:0,
        at:a.firstOpenAck.at-1,sourceRevision:0,routeRevision:d.opts.routeRevision || 0};
    let begin,finish,first=true;const entered=new Promise(r=>{begin=r;}),read=a.mp.getValue;
    a.mp.getValue=async k=>{
        if(first && k==='currentItemId'){first=false;begin();await new Promise(r=>{finish=r;});}
        return k==='currentItemId'?Buffer.from(rows[1].native):read(k);
    };
    try{
        p.notice(a.mp,'currentItemId',Buffer.from(rows[1].native));await entered;
        const request=p.pending;p.notice(a.mp,'currentItemPosition',{position:1,totalNumber:rows.length});finish();await request.done;
        await pending(x);
        assert(!d.played,'the diagnostics change must not pretend the existing race is fixed');
        assert(d.diagnostics.list().some(r=>r.code==='H_EPOCH'));
        const record=Array.from(d.diagnostics.reports.values()).find(r=>r.code==='H_EPOCH');
        assert(record.trace.some(e=>e.kind==='hud.skip-epoch'));
        console.log('PASS actual unresolved Position/epoch race produces a persisted H_EPOCH reason and event sequence');
    }finally{x.close();}
}
async function hudFailures(){
    const x=setup(),d=x.d,a=d.audio,p=d.nativePlaylist;
    try{
        const fields={currentItemId:{getter:{},event:{},schema:{t:'ByteBuffer'}},currentItemPosition:{getter:{},event:{},
            schema:{t:'Struct',e:[{n:'position',t:'UInt32'},{n:'totalNumber',t:'UInt32'}]}}};
        a.mp.subscribe=async()=>Promise.reject(null);await p.attach(a,{fields});
        assert(d.diagnostics.list().some(r=>r.code==='H_SUBSCRIBE'));
        a.playlistSupported=true;a.mp.callMethod=async()=>({EntError:'UNSUPPORTED'});
        await p.beforeFile(a,()=>true);assert(d.diagnostics.list().some(r=>r.code==='H_PLAYLIST'));
        const rows=['AAAAAAAAAAA','BBBBBBBBBBB'].map((id,pos)=>({id,native:id,pos})),state=p.player(a.mp);
        state.disabled=false;state.attached=true;
        a.opened={dev:1,ino:1};a.firstOpenAck={at:Date.now()};
        state.receipt={state,audio:a,cur:d.cur,gen:d.gen,grant:a.grant,rows,queueIndex:0,
            at:a.firstOpenAck.at-1,sourceRevision:0,routeRevision:d.opts.routeRevision || 0};
        a.mp.getValue=async()=>Promise.reject(null);
        p.notice(a.mp,'currentItemId',Buffer.from(rows[1].native));const request=p.pending;assert(request);
        await request.done;assert.strictEqual(p.pending,null,'null getter rejection must not wedge HUD selection');
        await pending(x);assert(d.diagnostics.list().some(r=>r.code==='H_READ'));
        console.log('PASS HUD subscription/publication failures and null getter rejection are saved and pending selection is cleared');
    }finally{x.close();}
}
async function diagnosticCompletion(){
    const x=setup(),diag=x.d.diagnostics;
    try{
        diag.hud('first-failure',{attempt:999},'H_EPOCH');diag.hud('second-failure',{attempt:999},'H_UNMAPPED');
        diag.hud('complete',{attempt:999,accepted:true});await pending(x);
        const reports=Array.from(diag.reports.values()).filter(r=>r.operation && r.operation.attempt===999);
        assert.strictEqual(reports.length,2);assert(reports.every(r=>r.hudOutcome==='complete' && r.trace.some(e=>e.kind==='hud.complete')));
        console.log('PASS all warnings for one HUD attempt retain its final completion sequence');
    }finally{x.close();}
}
async function factoryDiagnostics(){
    const x=setup(),api=require(path.join(service,'daemon'));
    const d=api.create({root:path.join(x.root,'factory'),wireguardInstalled:false,backend:async()=>({}),player:{noSetuid:true,log(){}}});
    const events=[];d.client={write(line){events.push(JSON.parse(line));}};
    try{
        const bad=path.join(x.root,'not-a-log-folder');fs.writeFileSync(bad,'fixture');const correct=d.opts.logDir;d.opts.logDir=bad;
        const packet={cmd:'diagnostic_client',code:'UI_RUNTIME',clientRef:'ui-retry-1',message:'persist failure fixture'};
        d.onLine(JSON.stringify(packet));await Promise.all(Array.from(d.diagnostics.pending));
        assert(events.filter(e=>e.diagnostic).every(e=>!e.diagnostic.persisted));
        d.opts.logDir=correct;d.onLine(JSON.stringify(packet));
        const ack=events.filter(e=>e.diagnostic).slice(-1)[0].diagnostic;assert(ack.persisted && ack.clientRef===packet.clientRef);
        assert.strictEqual(d.diagnostics.reports.size,1,'retries acknowledge the same report once persistence succeeds');
        const traces=[],failure=Object.assign(new Error('native selector specific rejection'),{code:'SOMEIP_FAIL'});
        for(const reject of [true,false]){
            const values={activeSourceId:'radio',sources:[{sourceId:'0',playerType:8,instanceId:'40',selectable:true}]};
            const p={isAvailable:async()=>true,getValue:async k=>values[k],callMethod:async()=>{if(reject)throw failure;return {result:'E_NOT_POSSIBLE'};}};
            const w=require('../../apps/maga_vkvideo/selected-source').watcher({signals:{proxy:async()=>p,on:async()=>{},onAvailable:async(p,f)=>f(true)}},null,data=>traces.push(data));
            try{assert.strictEqual(await w.activate(()=>true,false,1),'denied');}catch(e){assert.strictEqual(e,failure);}
        }
        for(const data of traces)d.onLine(JSON.stringify({cmd:'diagnostic_trace',kind:'source',data}));
        const replies=d.diagnostics.events.filter(e=>e.kind==='rpc-result' && e.data.role==='MediaSource');
        assert(replies.some(e=>e.data.error && e.data.error.code==='SOMEIP_FAIL' && e.data.error.message===failure.message));
        assert(replies.some(e=>e.data.result==='E_NOT_POSSIBLE'));
        console.log('PASS actual factory retries non-durable UI reports and retains selector rejection and failed enum outcomes');
    }finally{d.account.close();x.close();}
}
async function imagePublication(){
    const log={info(){},warn(){},error(){}},h=ui.harness({log}),vm=require('vm');
    const code=fs.readFileSync(path.resolve(__dirname,'../../kit/runtime/mgu.js'),'utf8');
    const uiClass=code.slice(code.indexOf('class Ui {'),code.indexOf('/* ---------------- home-screen widget'));
    const Ui=vm.runInNewContext(uiClass+'; Ui',{Buffer,Date,path,RHMI_RES:'/fixture/resources',RUN_TAG:'fixture',log,
        HmiText:class{},fs:{writeFileSync(){throw new Error('PNG_WRITE_FAILURE');}},setTimeout,clearTimeout});
    const instance=new Ui({rhmiApplication:{getByName:()=>({}),getResourceBundle:()=>({})}});
    await instance._image('VIEW_GFX',Buffer.from('png'));
    assert.strictEqual(h.last('diagnostic_client').code,'UI_HMI');assert(h.last('diagnostic_client').message.includes('PNG_WRITE_FAILURE'));
    console.log('PASS actual kit image-publication catch reaches the automatic UI error report instead of remaining log-only');
}

function frontend(){
    const h=ui.harness(),reports=[1,2].map(n=>({ref:'ref'+n,at:'2026-11-29T12:00:0'+n+'Z',code:'D_CATALOG',scope:'feed',
        message:'[D_CATALOG] Ошибка '+n,details:'[D_CATALOG] Полный отчёт '+n+'\nМаршруты BMW: 8 connecting'}));
    h.emit({ev:'error',msg:reports[0].message,diagnostic:reports[0]});
    h.press('notice:details');assert.strictEqual(h.state.detail.text,reports[0].details);h.press('detail:close');
    h.press('nav:settings');h.press('settings:diagnostics');assert(h.last('diagnostics'));
    h.emit({ev:'diagnostics',items:reports});assert.strictEqual(h.state.detail.text,reports[0].details);
    ui.safeTargets(h);h.press('diagnostics:older');assert.strictEqual(h.state.detail.text,reports[1].details);
    h.press('diagnostics:newer');assert.strictEqual(h.state.detail.text,reports[0].details);
    h.emit({ev:'diagnostic_update',diagnostic:Object.assign({},reports[0],{details:'Снимок завершён',severity:'error'})});
    assert.strictEqual(h.state.detail.text,'Снимок завершён');
    h.press('detail:close');h.emit({ev:'client_error',code:'UI_CONNECTION'});
    assert(h.state.latestDiagnostic.message.includes('UI_CONNECTION'));
    const playback=Object.assign({},reports[1],{ref:'play-error',scope:'playback',details:'Первый снимок'});
    h.emit({ev:'error',scope:'playback',msg:playback.message,ref:playback.ref,diagnostic:playback});
    h.emit({ev:'diagnostic_update',diagnostic:Object.assign({},playback,{details:'Последний снимок'})});
    h.actions.errorDetails();h.tick();assert.strictEqual(h.state.detail.text,'Последний снимок');
    h.press('detail:close');h.state.cache.busy=true;h.emit({ev:'cache',cleared:false});assert.strictEqual(h.last('diagnostic_client').code,'UI_CACHE');
    console.log('PASS actual UI journal, historical selection, detail updates and local connection failure');
}
(async()=>{await generic();await playback();await staleAndTimeout();await proxyContract();await failureIsolation();await lateNativeReply();
    await privacyAndCorrelation();await contextAndUnavailable();await hudRace();await hudFailures();await diagnosticCompletion();
    await factoryDiagnostics();await imagePublication();frontend();})()
    .catch(e=>{console.error(e.stack);process.exitCode=1;});
