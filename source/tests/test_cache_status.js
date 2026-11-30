'use strict';
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path');
const create=require('../service/daemon').create;
const root=fs.mkdtempSync(path.join(os.tmpdir(),'vk-cache-status-'));
function remove(file){if(fs.lstatSync(file).isDirectory()){fs.readdirSync(file).forEach(n=>remove(path.join(file,n)));fs.rmdirSync(file);}else fs.unlinkSync(file);}
(async()=>{
    const d=create({root,wireguardInstalled:false,backend:()=>Promise.resolve([]),player:{noSetuid:true,log:()=>{}}});
    fs.mkdirSync(d.opts.cacheDir);const events=[];d.emit=e=>events.push(e);
    await d.onLine('{"cmd":"cache_status"}');
    const event=events.find(e=>e.ev==='cache');
    assert.strictEqual(event.policy,'auto');assert.strictEqual(event.reserve,512*1024*1024);
    assert(Number.isFinite(event.free)&&event.free>=0);
    assert.strictEqual(event.available,Math.max(0,event.free-event.reserve));
    assert.strictEqual(event.bytes,0);
    fs.rmdirSync(d.opts.cacheDir);await d.onLine('{"cmd":"cache_status"}');
    const missing=events[events.length-1];assert.strictEqual(missing.policy,'auto');assert.strictEqual(missing.free,undefined);
    console.log('PASS: actual async disk-space query, automatic cache/reserve status and missing-directory fallback under '+process.version);
})().then(()=>remove(root),error=>{console.error(error.stack||error);process.exitCode=1;remove(root);});
