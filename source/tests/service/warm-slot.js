'use strict';
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const {EventEmitter} = require('events'), {PassThrough} = require('stream');
const {create, key} = require('../../service/daemon');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vidrive-warm-slot-'));
const id = key('8_4'), next = key('8_5');
const d = create({root,player:{noSetuid:true,log:()=>{}},backend:async()=>[]});
const jobs=[];
d.client={write:()=>{}};
d.emit=m=>{if(m.ev==='error')throw Error(m.msg);};
d.spawnFetchUid=(cmd,args)=>{
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill=()=>{child.emit('close',null,'SIGKILL');return true;};
    jobs.push({child,args,dir:args[args.length-1]});
    return child;
};
try {
    [id,next].forEach(i=>{d.library()[i]={id:i,duration_s:185};});
    const request = (id)=>d.onLine(JSON.stringify({cmd:'prefetch',id}));
    request(id); request(id);
    assert.strictEqual(jobs.length,1);
    assert.strictEqual(jobs[0].args[0],'prepare-audio');
    assert.strictEqual(d.preparedAudio(id),null);
    fs.writeFileSync(path.join(jobs[0].dir,'identity.json'),'[]');
    jobs[0].child.emit('close',0);
    d.startingAudio(id);
    assert.strictEqual(d.preparedAudio(id),jobs[0].dir);
    d.cur={id}; d.state='playing'; d.fullReady=true;
    d.queue=[id,next]; d.queueIndex=0;
    d.fetcher={};d.ytdlpTick();assert.strictEqual(jobs.length,1);
    d.fetcher=null;d.ytdlpTick();assert.strictEqual(jobs.length,2);
    assert.strictEqual(d.preparedAudio(id),null);
    assert(!fs.existsSync(jobs[0].dir));
    d.startingAudio(next);
    assert(!fs.existsSync(jobs[1].dir));
    d.cur=null; d.state='idle';
    request(id);
    d.onLine(JSON.stringify({cmd:'network',mode:'direct'}));
    assert(!fs.existsSync(jobs[2].dir));
    assert.strictEqual(d.preparedAudio(id),null);
    request(next);
    d.cancelPreparedAudio();
    assert(!fs.existsSync(jobs[3].dir));
    console.log('PASS selected-tile IPC, one slot, reuse, cancellation, next queue after foreground fetch, network invalidation');
} finally {
    d.cancelPreparedAudio();
    require('child_process').execFileSync('/bin/rm',['-rf','--',root]);
}
