'use strict';
const assert=require('assert');
const config=require('../../service/metadata_config'),Audio=require('../../service/player_core').Audio;
async function test(){
    let keys=['TITLE','ARTIST','COVER','CUSTOM'], writes=[], reject=false;
    let connected=false, played=false, delayed=false, foreign=false, reads=0;
    const a={opts:{log:()=>{}},init:async()=>{},waitAvailable:async()=>{},
        cc:{callMethod:async()=>{connected=true;return {amError:'E_OK',mainConnectionID:7};},
            getValue:async()=>{if(!connected)return [];reads++;const state=played && !delayed?2:1;delayed=false;return [{mainConnectionID:7,sourceID:foreign?9:1046,sinkID:1024,connectionState:state}];}},
        mp:{getValue:async k=>k==='currentItemMetadataConfig'?keys.slice():[],
            callMethod:async(k,args)=>{
                if(k==='playFile')played=true;
                if(k==='setMetadataConfig'){
                    assert(played);
                    if(reject)throw Error('unsupported');
                    keys=args.newConfig.slice(); writes.push(keys);
                }
                return {EntError:'OK'};
            }}};
    connected=false;
    await Audio.prototype.playNow.call(a,'/ours',()=>true);
    await a.metadataPending;
    assert.deepStrictEqual(keys,['TITLE','ARTIST','COVER','CUSTOM','FILE_NAME','DESCRIPTION']);
    assert(a.metadataLease);
    const h={id:7,cc:a.cc,mp:a.mp,metadataLease:a.metadataLease};
    await config.restore(h,()=>false,()=>true);
    assert.strictEqual(writes.length,1);
    keys.push('FOREIGN');
    await config.restore(h,()=>true,()=>true);
    assert.strictEqual(writes.length,1);
    keys.pop();
    await config.restore(h,()=>true,()=>true);
    assert.deepStrictEqual(keys,['TITLE','ARTIST','COVER','CUSTOM']);
    delayed=true; reads=0;
    connected=false;
    await Audio.prototype.playNow.call(a,'/retry',()=>true);
    await a.metadataPending;
    assert.strictEqual(reads,2);
    assert.strictEqual(writes.length,3);
    keys=['TITLE'];foreign=true;delayed=true;reads=0;
    connected=false;
    await Audio.prototype.playNow.call(a,'/foreign',()=>true);
    await a.metadataPending;
    assert.strictEqual(reads,1);assert.strictEqual(writes.length,3);
    foreign=false;reject=true;
    connected=false;
    await Audio.prototype.playNow.call(a,'/another',()=>true);
    await a.metadataPending;
    assert.strictEqual(a.activeFile,'/another');
    console.log('PASS metadata union, readback, compare-before-restore, foreign identity and nonfatal setter failure');
}
test().catch(e=>{console.error(e);process.exitCode=1;});
