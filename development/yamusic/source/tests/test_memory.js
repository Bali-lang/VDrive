'use strict';
// Exercise actual V8 collection of discarded frame objects while retaining the
// live artwork/queue. This runs in an isolated child with GC exposed on Node 8/26.
const assert=require('assert'),cp=require('child_process');
if(process.argv[2]!=='child'){
    const run=cp.spawnSync(process.execPath,['--expose-gc',__filename,'child'],{encoding:'utf8',timeout:15000});
    process.stdout.write(run.stdout||'');process.stderr.write(run.stderr||'');assert.strictEqual(run.status,0);process.exit(0);
}
const Memory=require('../apps/maga_yamusic/memory');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
(async()=>{
    global.gc();const baseline=process.memoryUsage().heapUsed;
    const artwork=Buffer.alloc(230400,91),queue=Array.from({length:80},(_,i)=>({id:String(i),title:'Live track '+i}));
    let discarded=Array.from({length:110000},(_,i)=>({id:i,points:[i,i+1,i+2,i+3],text:'temporary frame '+i}));
    const allocated=process.memoryUsage().heapUsed;assert(allocated>baseline+8*1048576);
    discarded=null;
    const logs=[];let calls=0;
    const watcher=Memory.watch({info:text=>logs.push(text)},{interval:20,threshold:1,collect:()=>{calls++;global.gc();}});
    await sleep(90);watcher.close();const count=calls;await sleep(50);
    assert(calls>0);assert.strictEqual(calls,count,'closing GUI must cancel future collection');
    const retained=process.memoryUsage().heapUsed;assert(retained<allocated-5*1048576,'discarded frame objects must be reclaimed');
    assert.strictEqual(artwork[12345],91);assert.strictEqual(queue[79].title,'Live track 79','live artwork and queue remain intact');
    assert.strictEqual(logs.length,1,'memory diagnostics must be rate limited');
    let quietCalls=0;
    const quiet=Memory.watch(null,{interval:10,threshold:Number.MAX_SAFE_INTEGER,collect:()=>quietCalls++});
    await sleep(35);quiet.close();assert.strictEqual(quietCalls,0,'small resident usage must not force GC');
    const unavailable=Memory.watch(null,{collect:null});unavailable.close();unavailable.close();
    console.log('PASS: actual V8 frame garbage reclaimed; live artwork/queue intact; small usage, missing GC, close and diagnostic rate limits retained');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
