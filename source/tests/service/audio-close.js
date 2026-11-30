'use strict';
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path'),cp=require('child_process');
const Audio=require('../../service/player_core').Audio, lease=require('../../service/audio_lease');
const cache=fs.mkdtempSync(path.join(os.tmpdir(),'vk-close-')),dir=path.join(cache,'AAAAAAAAAAA');
fs.mkdirSync(dir);const file=path.join(dir,'audio.head.m4a');fs.writeFileSync(file,'revision A');
const child=cp.spawn('python3',['-I','-u','-c',
    'import sys,ctypes;ctypes.CDLL(None).prctl(15,b"mediaengine",0,0,0);f=None\nfor name in sys.stdin:\n if f:f.close()\n f=open(name.strip(),"rb") if name.strip() else None\n print("ok",flush=True)']);
const wait=ms=>new Promise(r=>setTimeout(r,ms));
function openFD(name){return new Promise(r=>{child.stdout.once('data',r);child.stdin.write((name || '')+'\n');});}
async function until(fn){for(let i=0;i<250;i++){if(fn())return;await wait(10);}throw Error('native fixture timed out');}
function native() {
    const s={rows:[],state:'PLAYER_STATE_STOP',name:'',stops:0,closes:0,opens:0,ids:0};
    const a=new Audio({cacheDir:cache,log:()=>{},foregroundSkip:true,retireNativeAudio:true,pinAudioHead:true,routeNotifications:true},{});
    s.set=rows=>{s.rows=rows;lease.observe(a.opts,rows);};
    a.cc={getValue:async()=>s.rows,callMethod:async(op,arg)=>{
        if(op==='connect'){
            const id=++s.ids;s.set([{sourceID:1046,sinkID:1024,mainConnectionID:id,connectionState:2}]);
            return {amError:'E_OK',mainConnectionID:id};
        }
        assert.strictEqual(op,'disconnect');s.closes++;if(!s.holdFirst || s.closes>1)s.set([]);return {amError:'E_OK'};
    }};
    a.mp={getValue:async k=>k==='playerState'?s.state:k==='currentItemPath'?(s.name?[{name:s.name}]:[]):
        k==='currentItemMetadata'?(s.emptyMetadata?[]:[{key:'TITLE'}]):[],callMethod:async(op,q)=>{
        if(op==='playFile'){s.opens++;s.name=q.path;
            if(s.openDelay)await s.openDelay();
            else{await openFD(s.name);s.state='PLAYER_STATE_PLAY';}
            return {EntError:'OK'};
        }
        if(op==='sendButtonEvent'){assert.strictEqual(q.button,'STOP');s.stops++;s.state='PLAYER_STATE_STOP';
            if(s.interrupt)s.interrupt();return {EntError:'OK'};}
        return {EntError:'OK'};
    }};
    a.init=async()=>{};a.waitAvailable=async()=>{};return {a,s};
}
(async()=>{
    const first=native();let current=true,ack;
    first.s.openDelay=()=>new Promise(r=>{ack=r;});
    const open=first.a.play(file,()=>current);await until(()=>ack);
    const pin=first.s.name;
    fs.writeFileSync(file+'.next','revision B');fs.renameSync(file+'.next',file);
    assert.strictEqual(fs.readFileSync(pin,'utf8'),'revision A');
    current=false;const close=first.a.release();ack();await open;await close;
    assert.strictEqual(first.s.stops,0);assert.strictEqual(first.s.closes,0);
    await openFD(pin);first.s.state='PLAYER_STATE_PLAY';
    await until(()=>first.s.stops===1 && first.s.closes===1);
    await until(()=>!fs.existsSync(pin));assert.strictEqual(first.s.opens,1);

    const retry=native();retry.s.holdFirst=true;
    await retry.a.play(file);await retry.a.release();
    await retry.a.play(file);assert.strictEqual(retry.s.stops,1);assert.strictEqual(retry.s.closes,2);
    assert.strictEqual(retry.s.opens,2);assert.strictEqual(retry.a.connId,2);
    await retry.a.release();

    for(const cause of ['empty','foreign-path','foreign-metadata','getter-timeout','play','play-stale','availability','duplicate','ABA']){
        const {a,s}=native();
        await a.play(file);s.holdFirst=true;s.emptyMetadata=true;
        const get=a.mp.getValue,rows=s.rows.slice(),oldFile=s.name;
        s.interrupt=()=>{
            s.name=cause==='foreign-path'?'/other/music.m4a':'';
            if(cause==='play' || cause==='play-stale')s.state='PLAYER_STATE_PLAY';
            if(cause==='availability')lease.observe(a.opts,null);
            if(cause==='ABA'){s.set([]);s.set(rows);}
            if(cause==='duplicate')s.set(rows.concat([Object.assign({},rows[0],{mainConnectionID:51})]));
            a.mp.getValue=async k=>{
                if(k==='currentItemMetadata' && cause==='play-stale')return [{key:'FILE_NAME',value:{stringValue:oldFile}}];
                if(k==='currentItemMetadata' && cause==='foreign-metadata')return [{key:'FILE_NAME',value:{stringValue:'/foreign'}}];
                if(k==='currentItemPath' && cause==='getter-timeout')throw Error('unavailable');
                return get(k);
            };
        };
        await a.release();await wait(700);
        assert.strictEqual(s.stops,1,cause);
        assert.strictEqual(s.closes,cause==='empty'?2:['availability','duplicate','ABA'].includes(cause)?0:1,cause);
        s.set([]);
    }
    const mixed=native();await mixed.a.play(file);
    mixed.s.set(mixed.s.rows.concat([Object.assign({},mixed.s.rows[0],{mainConnectionID:50,connectionState:4})]));
    await mixed.a.release();assert.strictEqual(mixed.s.closes,1);await mixed.a.play(file);await mixed.a.release();
    const aba=native();await aba.a.play(file);
    const old=aba.s.rows.slice();aba.s.interrupt=()=>{aba.s.set([]);aba.s.set(old);aba.s.name='/other';aba.s.state='PLAYER_STATE_PLAY';};
    await aba.a.release();assert.strictEqual(aba.s.stops,1);assert.strictEqual(aba.s.closes,0);
    const foreign=native();await foreign.a.play(file);
    foreign.s.name='/other';const rows=foreign.s.rows.slice();foreign.s.set([]);foreign.s.set(rows);
    await foreign.a.release();assert.strictEqual(foreign.s.stops+foreign.s.closes,0);
    const stale=native();await stale.a.play(file);
    const oldFile=stale.s.name,read=stale.a.mp.getValue;
    stale.a.mp.getValue=async k=>k==='currentItemMetadata'?[{key:16,value:{stringValue:oldFile}}]:read(k);
    stale.s.name='/other-app/music.m4a';await openFD('');
    await stale.a.release();assert.strictEqual(stale.s.stops+stale.s.closes,0);
    stale.s.set([]);
    console.log('PASS late ACK then PLAY after exit, pinned audio revision, disconnect ACK before removal, next play, foreign takeover and same-ID ABA');
})().catch(e=>{console.error(e);process.exitCode=1;}).then(()=>{
    child.stdin.end();cp.execFileSync('rm',['-rf','--',cache]);
});
