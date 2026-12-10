'use strict';
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path');
const WarmCache=require('../service/warm_cache').WarmCache,U=require('../service/util');
const MIB=1048576;
(async()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'yamusic-warm-')),cache=path.join(root,'cache');fs.mkdirSync(cache);
    let account={connected:true,uid:'99',serial:1},warm;
    const opts={root,cacheDir:cache,limitBytes:1024,account:()=>account,freeBytes:()=>2048*MIB};
    const item=id=>({type:'track',id:String(id),title:'Трек '+id,artist:'Исполнитель',durationMs:1000,available:true});
    const source={codec:'flac',quality:'lossless',requestedQuality:'lossless',bitsPerSample:16,sampleRate:44100,losslessRequested:true,url:'private-signed-url',access_token:'private-token'};
    async function save(id,size,quality){
        quality=quality||'lossless';const file=path.join(cache,'input-'+id+'-'+quality);fs.writeFileSync(file,Buffer.alloc(size,Number(id)));
        await warm.remember(String(id),quality,file,{bytes:size,durationMs:1000,source:quality==='lossless'?source:{codec:'mp3',quality:'nq'}},item(id));
        return file;
    }
    try{
        warm=new WarmCache(opts);await save('1',64);warm.catalogue(0,{items:[item(1),item(2)],more:true});
        const index=fs.readFileSync(path.join(warm.account().dir,'index.json'),'utf8');assert(!/private/.test(index),'credentials/CDN addresses never persist');
        await warm.close();warm=new WarmCache(opts);
        assert(warm.has('1','lossless'),'audio survives process restart');assert.strictEqual(warm.browse(0).items[0].id,'1','collection listing survives restart');
        const reused=await warm.materialize('1','lossless',path.join(cache,'reused.audio'));
        assert(reused.cached);assert.strictEqual(reused.source.codec,'flac');assert.strictEqual(reused.source.bitsPerSample,16);
        assert(fs.readFileSync(reused.path).equals(Buffer.alloc(64,1)),'warm start reuses the exact audio bytes');
        assert.strictEqual(await warm.materialize('1','nq',path.join(cache,'wrong-quality')),null,'online quality requests never silently reuse another quality');
        assert(await warm.materialize('1','nq',path.join(cache,'offline-alternate'),true),'offline mode can use the available original format');
        account={connected:true,uid:'100',serial:2};assert.strictEqual(warm.browse(0),null);assert.strictEqual(await warm.materialize('1','lossless',path.join(cache,'other-account')),null);
        account={connected:true,uid:'99',serial:3};assert(warm.has('1','lossless'),'returning to the same account recovers its own copies');
        const manual=path.join(root,'manual-download');fs.writeFileSync(manual,'keep');warm.clear();assert.strictEqual(warm.bytes(),0);assert.strictEqual(fs.readFileSync(manual,'utf8'),'keep');
        const file=path.join(cache,'racing');fs.writeFileSync(file,Buffer.alloc(32));
        const pending=warm.remember('7','lossless',file,{bytes:32,source,durationMs:1000},item(7));warm.clear();await pending;
        assert(!warm.has('7','lossless'),'an in-flight copy cannot resurrect cleared cache');
        warm.limit=32;await save('1',16);await save('2',16);
        const dir=warm.account().dir;fs.utimesSync(path.join(dir,'1-lossless.audio'),new Date(1000),new Date(1000));fs.utimesSync(path.join(dir,'2-lossless.audio'),new Date(2000),new Date(2000));
        await warm.materialize('1','lossless',path.join(cache,'touch-first'));await save('3',16);
        assert(warm.has('1','lossless'));assert(!warm.has('2','lossless'));assert(warm.has('3','lossless'));assert(warm.bytes()<=32,'LRU stays within its total disk budget');
        warm.o.freeBytes=()=>512*MIB;assert(await warm.spaceFor(16));assert(warm.bytes()<=16,'low free space evicts automatic entries before fetching');
        const bad=path.join(root,'outside');fs.writeFileSync(bad,'outside');await assert.rejects(()=>warm.remember('9','nq',bad,{bytes:7,source:{codec:'mp3'}},item(9)),/путь/);
        console.log('PASS: persistent FLAC/MP3 bytes and listing, restart, account/quality isolation, manual-file preservation, clear race, LRU and disk reserve');
    }finally{if(warm)await warm.close();U.remove(root);}
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
