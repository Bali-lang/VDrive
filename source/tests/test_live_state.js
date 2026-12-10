'use strict';
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path');
const EventEmitter=require('events'),PassThrough=require('stream').PassThrough;
const create=require('../service/daemon').create;
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn){for(let n=0;n<400;n++){if(fn())return;await wait(5);}throw Error('condition timeout');}
function player(){
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'vdrive-live-state-'));
    const d=create({root,wireguardInstalled:false,player:{noSetuid:true,log:()=>{}},
        backend:async()=>({items:[{vk_id:'10_1',title:'Live',is_live:true,playable:true}]})});
    fs.mkdirSync(d.opts.cacheDir);d.emit=()=>{};
    return {d,root};
}
async function stateIsolation(){
    const {d,root}=player();
    try{
        const file=path.join(d.opts.cacheDir,'live-ABCXYZ','w0','audio.m4a');
        d.cur={id:'LIVE0000001',live:true,gen:d.gen};d.head={ms:30000};d.fullReady=false;
        const selected=d.opts.selectNativeFile(file);
        assert.strictEqual(selected,file);
        const dir=path.join(d.opts.cacheDir,'VIDEO000001');fs.mkdirSync(dir);
        const head=path.join(dir,'audio.head.m4a'),full=path.join(dir,'audio.m4a');
        fs.writeFileSync(head,'head');fs.writeFileSync(full,'full');
        d.cur={id:'VIDEO000001',dir,gen:d.gen,latestHeadMs:60000};d.head={ms:30000};
        assert.strictEqual(d.opts.selectNativeFile(head),head);assert.strictEqual(d.head.ms,60000);
        d.fullReady=true;assert.strictEqual(d.opts.selectNativeFile(head),full);assert.strictEqual(d.head,null);
        d.backgroundButtons.transfer={};
        assert.doesNotThrow(()=>d.prune(),'an optional handoff directory is not a path');
        d.backgroundButtons.transfer=null;
        d.head={ms:30000};d.headWait=true;d.fullReady=true;d.stoppedAt=10000;d.settle={ms:10000};
        await d.stop('idle');
        const id='LIVE0000001';d.library=()=>({[id]:{id,vk_id:'10_1',title:'Live',is_live:true}});
        let flags=null;
        d.live.start=async()=>{flags={head:d.head,headWait:d.headWait,fullReady:d.fullReady,stoppedAt:d.stoppedAt,settle:d.settle};};
        await d.play(id,'640x360',false,0,'360');
        assert.deepStrictEqual(flags,{head:null,headWait:false,fullReady:false,stoppedAt:null,settle:null});
        console.log('PASS stale VOD state -> live selector, ordinary VOD selection, optional handoff dir and cold live state reset');
    }finally{d.backgroundButtons.transfer=null;await d.close();d.rmTree(root);}
}
async function unavailable(){
    const {d,root}=player(),events=[];let child,starts=0;
    d.emit=e=>events.push(e);d.client={write:()=>true,destroy:()=>{}};
    d.audio.init=async()=>{starts++;throw Error('unexpected native audio open');};
    d.spawnFetchUid=()=>{
        child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.exitCode=null;
        child.kill=()=>{child.signalCode='SIGTERM';setImmediate(()=>child.emit('close',null,'SIGTERM'));};
        return child;
    };
    try{
        await d.onLine('{"cmd":"feed","which":"live"}');
        const id=events.find(e=>e.ev==='feed').items[0].id;
        d.head={ms:30000};d.headWait=true;
        await d.onLine(JSON.stringify({cmd:'play',id,quality:360}));
        child.stderr.write('Эфир недоступен');child.exitCode=1;child.emit('close',1);
        await until(()=>events.some(e=>e.ev==='error'));
        assert.strictEqual(starts,0,'absent stream never tries to open an audio path');
        const error=events.find(e=>e.ev==='error').msg;
        assert(/^(?:\[D_LIVE\] )?Эфир недоступен$/.test(error),error);assert(!/Path must|undefined/.test(error));
        console.log('PASS unavailable stream -> readable producer failure with zero native audio opens');
    }finally{await d.close();d.rmTree(root);}
}
(async()=>{await stateIsolation();await unavailable();})().catch(e=>{console.error(e.stack||e);process.exitCode=1;});
