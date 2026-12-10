'use strict';
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path'),Bridge=require('../service/bridge').Bridge,U=require('../service/util');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'yamusic-priority-')),worker=path.join(root,'worker');
fs.writeFileSync(worker,'#!/usr/bin/python3\nimport json,sys,time,os\nfrom pathlib import Path\nr=json.load(sys.stdin)\nPath(r["marker"]).write_text(str(os.getpid()))\nwhile r.get("gate") and not Path(r["gate"]).exists():time.sleep(0.01)\nprint(json.dumps({"ok":True,"result":{"done":True}}))\n',{mode:0o755});
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(test){for(let n=0;n<600;n++){if(test())return;await delay(5);}throw new Error('Priority fixture timed out');}
(async()=>{
    for(const method of ['download','segment']){
        const bridge=new Bridge({noSetuid:true,python:worker,stateDir:root}),name=method+'-';
        const args=key=>({marker:path.join(root,name+key+'.started'),gate:path.join(root,name+key+'.go')});
        try{
            const a=args('background'),b=args('queued'),front=args('foreground');
            const background=bridge.run('download',a,'offline-1').catch(error=>error);await until(()=>fs.existsSync(a.marker));
            const pid=Number(fs.readFileSync(a.marker,'utf8')),queued=bridge.run('download',b,'offline-2');await delay(20);assert(!fs.existsSync(b.marker),'only one heavy worker can run');
            const meta=path.join(root,name+'metadata.started');await bridge.run('browse',{marker:meta},'browse');assert(fs.existsSync(meta),'metadata is not blocked behind the audio queue');
            const foreground=bridge.run(method,front,method==='segment'?'player':'player-file-7');
            const error=await background;assert.strictEqual(error.code,'CANCELLED');assert.throws(()=>process.kill(pid,0),'background cancellation settles after child exit');
            await until(()=>fs.existsSync(front.marker));assert(!fs.existsSync(b.marker),'playback has priority over a queued library track');
            fs.writeFileSync(front.gate,'go');await foreground;await until(()=>fs.existsSync(b.marker));fs.writeFileSync(b.gate,'go');await queued;
            assert.strictEqual(bridge.running,0);
        }finally{bridge.close();}
    }
    const bridge=new Bridge({noSetuid:true,python:worker,stateDir:root}),waiting=[];
    const args=n=>({marker:path.join(root,'reserve-'+n+'.started'),gate:path.join(root,'reserve-'+n+'.go')});
    try{
        for(let n=0;n<3;n++)waiting.push(bridge.run('thumbnail',args(n),'cover').catch(error=>error));
        await until(()=>[0,1,2].every(n=>fs.existsSync(args(n).marker)));
        for(let n=3;n<24;n++)waiting.push(bridge.run('thumbnail',args(n),'cover').catch(error=>error));
        await delay(20);assert(!fs.existsSync(args(3).marker),'a cover cannot occupy the reserved playback worker');
        const front=args('audio'),urgent=bridge.run('download',front,'player-file-100');
        await until(()=>fs.existsSync(front.marker));assert.strictEqual(bridge.running,4,'a ready playback slot survives a saturated artwork queue');
        fs.writeFileSync(front.gate,'go');await urgent;
    }finally{bridge.close();await Promise.all(waiting);}
    console.log('PASS: one real MP3 worker, foreground preemption, worker-exit barrier and a reserved audio slot under saturated cover requests');
})().catch(error=>{console.error(error.stack);process.exitCode=1;}).then(()=>U.remove(root));
