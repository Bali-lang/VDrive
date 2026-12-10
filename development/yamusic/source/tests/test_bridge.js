'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),os=require('os'),Bridge=require('../service/bridge').Bridge,U=require('../service/util');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'yamusic-bridge-')),python='/usr/bin/python3';
const worker=path.join(root,'fixture-worker');
const firstChunk=path.join(root,'first-chunk');
fs.writeFileSync(worker,`#!/usr/bin/python3
import sys,json,time,os
r=json.load(sys.stdin)
if r["method"]=="wait":time.sleep(60)
if r["method"]=="title":
    text=json.dumps({"ok":True,"result":"Ёж"},ensure_ascii=False).encode("utf-8")
    cut=text.index("Ё".encode("utf-8"))+1
    sys.stdout.buffer.write(text[:cut])
    sys.stdout.buffer.flush()
    while not os.path.isfile(r["gate"]):time.sleep(0.005)
    sys.stdout.buffer.write(text[cut:])
else:print(json.dumps({"ok":True,"result":{"value":1}}))
`,{mode:0o755});
const bridge=new Bridge({stateDir:root,noSetuid:true,python:worker});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
(async()=>{
    assert.deepStrictEqual(await bridge.run('fast',{credentials:{access_token:'fixture'}},'a'),{value:1});
    const title=bridge.run('title',{gate:firstChunk},'title');
    Array.from(bridge.jobs)[0].child.stdout.once('data',()=>fs.writeFileSync(firstChunk,'ready'));
    assert.strictEqual(await title,'Ёж','preserve a Cyrillic character split across pipe reads');
    const cancelled=bridge.run('wait',{},'slow').catch(e=>e);
    const job=Array.from(bridge.jobs)[0],pid=job.child.pid;assert(pid>0);
    bridge.cancel('slow');const error=await cancelled;assert.strictEqual(error.code,'CANCELLED');
    assert.throws(()=>process.kill(pid,0),'cancel rejection must wait for worker exit before cache cleanup');
    let alive=true;for(let n=0;n<100;n++){try{process.kill(pid,0);}catch(e){alive=false;break;}await sleep(5);}assert(!alive,'cancel must kill the network worker');
    assert.strictEqual(bridge.running,0);bridge.close();
    const actual=new Bridge({stateDir:root,noSetuid:true,python:python});let failure;
    try{await actual.run('fixture_unknown_method',{},'test');}catch(e){failure=e;}
    assert(failure);assert.strictEqual(failure.code,'BAD_REQUEST','actual isolated Python entrypoint executes and returns a structured error');
    const source=path.join(root,'silent-fixture.mp3'),fragment=path.join(root,'fragment.mp3'),frame=Buffer.alloc(417);frame.writeUInt32BE(0xfffb9000,0);
    fs.writeFileSync(source,Buffer.concat(Array.from({length:12},()=>frame)));
    const segment=await actual.run('segment',{source:source,path:fragment,ms:100},'media');assert(fs.statSync(fragment).size>0);assert(segment.offsetMs<=100&&segment.offsetMs>70);assert(segment.durationMs>0);
    actual.close();
    const slots=new Bridge({stateDir:root,noSetuid:true}),started=[];
    slots.spawn=job=>{started.push(job.method+':'+job.owner);job.cancel=()=>{
        slots.jobs.delete(job);slots.running--;job.reject(U.error('fixture cancellation','CANCELLED'));
    };};
    const pending=[];
    for(let i=0;i<3;i++)pending.push(slots.run('thumbnail',{},'cover-visible-'+i).catch(()=>{}));
    pending.push(slots.run('thumbnail',{},'cover-current-waiting').catch(()=>{}));
    pending.push(slots.run('stream',{},'player-file-1').catch(()=>{}));
    assert(started.includes('stream:player-file-1'),'a queued current cover cannot hide an eligible audio request from the reserved worker slot');
    assert(!started.includes('thumbnail:cover-current-waiting'),'the reserved slot remains available to audio');
    slots.close();await Promise.all(pending);
    U.remove(root);console.log('PASS: real subprocess JSON bridge, structured Python errors, credential stdin and worker cancellation');
})().catch(e=>{console.error(e.stack);bridge.close();U.remove(root);process.exitCode=1;});
