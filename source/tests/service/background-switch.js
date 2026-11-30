'use strict';
const assert=require('assert');
const Background=require('../../service/background_buttons').BackgroundButtons;
function fixture(){
    const client={}, log=[], row={mainConnectionID:7,sourceID:1046,sinkID:1024,connectionState:2};
    const f={file:'/old',selected:'VK',row:row,clock:0,state:'PLAYER_STATE_PLAY'};
    const cc={getValue:async()=>[f.row],callMethod:async(name,args)=>{log.push([name,args.mainConnectionID]);return {amError:'E_OK'};}};
    const mp={getValue:async key=>{
        if(key==='currentItemMetadata')return [{key:16,value:{stringValue:f.file}}];
        if(key==='currentItemTime'){
            if(f.badClock)throw Error('clock unavailable');
            return {elapsed:f.clock+=110,total:9000};
        }
        if(key==='playerState')return f.state;
    },callMethod:async(name,args)=>{log.push([name,args.path]);f.file=args.path;return {EntError:'OK'};}};
    const b=new Background({client:client,audioMarker:()=>null,gen:1,log:()=>{}});
    b.selected=async()=>({id:f.selected,revision:b.revision});
    const h={client:client,id:7,file:'/old',cc:cc,mp:mp,source:'VK'};
    b.transfer=h;
    return Object.assign(f,{b:b,h:h,log:log});
}
async function run(){
    const a=fixture(),audio={};
    await a.b.open(a.h,audio,'/new',()=>true);
    assert.deepStrictEqual(a.log,[['playFile','/new']]);
    assert.strictEqual(audio.activeFile,'/new');
    const ready=fixture(), fs=require('fs'), path=require('path');
    const dir=fs.mkdtempSync(path.join(require('os').tmpdir(),'vk-late-full-'));
    const full=path.join(dir,'audio.m4a');fs.writeFileSync(full,'published');
    ready.b.d.cur={dir};ready.b.d.head={ms:30000,startup:true};
    ready.b.selected=async()=>{
        await new Promise(r=>setImmediate(r));ready.b.d.fullReady=true;
        return {id:ready.selected,revision:ready.b.revision};
    };
    try{
        await ready.b.open(ready.h,{},path.join(dir,'audio.head.m4a'),()=>true);
        assert.deepStrictEqual(ready.log,[['playFile',full]]);assert.strictEqual(ready.b.d.head,null);
    }finally{fs.unlinkSync(full);fs.rmdirSync(dir);}
    const b=fixture();
    b.badClock=true;
    await b.b.open(b.h,{},'/new',()=>true).then(()=>assert.fail('missing clock accepted'),()=>{});
    b.state='PLAYER_STATE_STOP';b.b.d.client=null;b.selected=null;
    await b.b.cancel();
    assert.deepStrictEqual(b.log,[['playFile','/new'],['disconnect',7]]);
    for(const foreign of ['file','connection','selection']){
        const t=fixture();
        t.b.selected=async()=>{
            if(foreign==='file')t.file='/other';
            if(foreign==='connection')t.row=Object.assign({},t.row,{mainConnectionID:8});
            return {id:foreign==='selection'?'other':'VK',revision:0};
        };
        assert.strictEqual(await t.b.proof(t.h,()=>true),null);
        if(foreign==='selection')t.file='/other';
        await t.b.cancel();
        assert.deepStrictEqual(t.log,[]);
    }
    console.log('PASS background ownership, selected-source race, new native clock, cleanup after failed clock, foreign route/file');
}
run().catch(e=>{console.error(e);process.exitCode=1;});
