'use strict';
// Real seek/open code and decoder FD -> failure capture before cleanup ->
// actual controller/rendered error and its reachable details page.
const assert=require('assert'),fs=require('fs'),path=require('path'),os=require('os');
const service=process.env.TEST_SERVICE || path.resolve(__dirname,'../../service');
const core=require(path.join(service,'player_core')),restart=require(path.join(service,'seek_restart'));
const diagnostics=require(path.join(service,'seek_diagnostics')),identity=require(path.join(service,'audio_identity'));
const fixture=require('./idle/native-model'),engine=require('./idle/native-engine')();
const ui=require('../test_ui');
const OPEN='BMW не подтвердила открытие звука после перемотки';
function shown(error){
    const h=ui.harness(),item=ui.item(0,{title:'Очень длинное название видео '.repeat(6)});
    h.emit({ev:'feed',which:'home',items:[item],next:null});h.press('video:'+item.id);
    h.emit({ev:'state',state:'playing',id:item.id,title:item.title,buffering:false});
    h.emit({ev:'state',state:'error',id:item.id});h.emit(error);
    assert.strictEqual(h.state.playError,error.msg);
    assert(h.cv.textCalls.some(t=>t.includes('['+error.code+']')),'code visible without opening details');
    ui.safeTargets(h);
    const target=h.targets().find(t=>t.key==='player:error');
    const button=h.targets().find(t=>t.key==='player:details');
    assert(target.y+target.h<=button.y,'two-line error must not overlap action buttons');
    h.press('player:error');assert.strictEqual(h.state.detail.title,'Ошибка воспроизведения');
    assert(h.state.detail.text.includes(error.ref));assert(h.state.detail.text.includes(error.code));
    assert(h.state.detail.text.includes('Плеер:'));
    assert(h.cv.textCalls.some(t=>t.includes('дескриптор нового файла')),'key decoder evidence visible on first details page');
    h.press('detail:close');h.emit({ev:'error',msg:'Другая ошибка'});
    h.press('player:error');assert.strictEqual(h.state.detail.text,'Другая ошибка','later legacy errors must not display an earlier seek snapshot');
    h.press('detail:close');h.emit({ev:'state',state:'playing',id:item.id,buffering:false});
    assert.strictEqual(h.state.playError,'');assert.strictEqual(h.state.playErrorDetails,'');
}
async function failure(kind,expected){
    const s=fixture.model(service,engine,'own'),now=Date.now;
    const logDir=path.join(s.opts.stateDir,'log');fs.mkdirSync(logDir);s.opts.logDir=logDir;
    let offset=0;Date.now=()=>now()+offset;
    try{
        s.publish([s.rows[0]]);
        const call=s.a.cc.callMethod.bind(s.a.cc);
        s.a.cc.callMethod=async(k,q)=>{
            const r=await call(k,q);if(k==='connect')s.publish([s.rows[0],fixture.row(2,'CS_CONNECTED')]);return r;
        };
        const routeRead=s.a.cc.getValue.bind(s.a.cc);
        s.a.cc.getValue=async k=>s.a.activeFile && kind==='route'?
            [s.rows[0],fixture.row(9,'CS_CONNECTED')]:routeRead(k);
        s.onRequest=async file=>{
            await s.playing(file);s.state='PLAYER_STATE_STOP';s.time={elapsed:kind==='clock'?9000:0,total:60000};
            if(['fd','short'].includes(kind))await engine.open(s.first);
            if(kind==='path')s.path=[{name:'/foreign/private-secret.m4a'}];
            if(kind==='metadata')s.meta=[{key:'FILE_NAME',value:{stringValue:'/foreign/private-secret.m4a'}}];
            if(kind==='fields')s.path=null;
            return {EntError:'OK'};
        };
        s.onRead=async k=>{
            if(k==='currentItemTime')offset+=1000;
            if(s.a.activeFile && k==='currentItemMetadata'){
                if(kind==='read')throw Error('https://secret.invalid/private?token=SECRET');
            }
        };
        const target=kind==='short'?45000:5500000;
        const restore={ms:target,seekRestart:{current:()=>s.current,previous:{file:s.first,opened:identity.fileStamp(s.first)}}};
        const c={audioOrigin:target-1000,videoOrigin:target-1000,windowTarget:target,seekRestart:restore,
            durationMs:kind==='short'?90000:14237000,gen:1};
        const events=[],d={audio:s.a,cur:c,gen:1,restart:restore,opts:s.opts,videoOn:false,log(){},
            recordSeekFailure:core.Daemon.prototype.recordSeekFailure,cancelTickWait(){},killYtdec(){},
            stopFetch:async()=>{},setState(v){this.state=v;},emit(e){events.push(e);}};
        let error;
        try{await restart.open(d,s.full,1,restore);}catch(e){error=e;}
        assert(error,'fixture must reproduce a seek failure');
        assert(!s.calls.some(r=>r.button==='PLAY' || r.k==='setTime'),'diagnostics must not start or seek rejected audio');
        s.a.release=async()=>{
            const saved=JSON.parse(fs.readFileSync(path.join(s.opts.stateDir,'audio-last-seek.json')));
            assert.strictEqual(saved.error.code,expected,'failure is persisted before releasing the decoder: '+JSON.stringify({kind,code:saved.error.code,startup:saved.startup}));
            await engine.open(null);s.path=[];s.meta=[];s.time={elapsed:0,total:0};
        };
        await core.Daemon.prototype.failPlayback.call(d,error.message);
        const event=events.find(x=>x.ev==='error');assert(event);assert.strictEqual(event.code,expected);
        assert.notStrictEqual(event.msg,OPEN);assert.strictEqual(d.state,'error');
        const last=JSON.parse(fs.readFileSync(path.join(s.opts.stateDir,'audio-last-seek.json')));
        const history=fs.readFileSync(path.join(logDir,'audio-seek.jsonl'),'utf8');
        const row=JSON.parse(history.trim());assert.strictEqual(row.error.code,expected);assert.strictEqual(row.ref,event.ref);
        assert.strictEqual(row.target,target);
        if(kind!=='read')assert.strictEqual(row.startup.state,'PLAYER_STATE_STOP');
        assert(!history.includes('private-secret'));assert(!history.includes('secret.invalid'));assert(!history.includes('token='));
        assert(!history.includes(s.first));assert(!history.includes(s.full));assert(!history.includes(s.a.activeFile));
        assert(last.historyWritten);if(kind==='read')assert(last.startup.readFailures.includes('currentItemMetadata'));
        shown(event);console.log('PASS seek diagnostic '+kind+' -> '+expected+' -> JSON/history/UI details');
    }finally{Date.now=now;await s.dispose();}
}
function journal(){
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vdrive-seek-log-')),opts={logDir:dir};
    try{
        const file=path.join(dir,'audio-seek.jsonl');fs.writeFileSync(file,'x'.repeat(256*1024));
        assert(diagnostics.append(opts,{ref:'one',error:{code:'S_ROUTE'}}));
        assert.strictEqual(fs.statSync(file+'.1').size,256*1024);assert.strictEqual(JSON.parse(fs.readFileSync(file)).ref,'one');
        assert.strictEqual(fs.statSync(file).mode&0o777,0o600);
        assert.strictEqual(diagnostics.append({logDir:path.join(dir,'absent')},{ref:'two'}),false);
        console.log('PASS bounded journal rotation, private modes and nonfatal write failure');
    }finally{for(const f of fs.readdirSync(dir))fs.unlinkSync(path.join(dir,f));fs.rmdirSync(dir);}
}
(async()=>{
    await engine.ready;
    for(const [kind,code] of [['route','S_ROUTE'],['path','S_PATH'],['metadata','S_META'],['fields','S_FIELDS'],
        ['fd','S_FD'],['short','S_FD'],['clock','S_CLOCK'],['read','S_READ']])await failure(kind,code);
    assert.strictEqual(diagnostics.issue(null,'Аудиоплеер не подтвердил перемотку: нужно 1000 мс, получено 0 мс').code,'S_POS');
    assert.strictEqual(diagnostics.issue(null,'unrelated playback failure'),null);
    journal();
})().catch(e=>{console.error(e.stack);process.exitCode=1;}).then(()=>engine.close());
