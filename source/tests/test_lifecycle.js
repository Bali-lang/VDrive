'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),os=require('os'),EventEmitter=require('events');
const create=require('../service/daemon').create;
const root=fs.mkdtempSync(path.join(os.tmpdir(),'vk-lifecycle-'));
function media(d,id){
 const folder=path.join(d.opts.cacheDir,id);fs.mkdirSync(folder,{recursive:true});
 for(const name of ['audio.m4a','video.h264.part','index.bin'])fs.writeFileSync(path.join(folder,name),Buffer.alloc(32));
 return folder;
}
function player(name){
 const d=create({root:path.join(root,name),wireguardInstalled:false,backend:async()=>[],player:{noSetuid:true,log:()=>{}}});
 d.audio.release=async()=>{};d.emit=()=>{};d.rc.off=async()=>{};d.rc.close=async()=>{};
 d.pos={};d.opts.keep=0;return d;
}
(async()=>{
 const d=player('stop');const folder=media(d,'STREAM00001');
 d.cur={id:'STREAM00001',dir:folder};
 assert(d.cacheBytes()>0);await d.onLine('{"cmd":"stop"}');assert(!fs.existsSync(folder));
 const second=media(d,'STREAM00002');d.cur={id:'STREAM00002',dir:second};
 await d.onLine('{"cmd":"clear_cache"}');assert.strictEqual(d.cacheBytes(),0);
 const disconnected=player('disconnect');const third=media(disconnected,'STREAM00003');
 disconnected.cur={id:'STREAM00003',dir:third};
 const client=new EventEmitter();client.setEncoding=()=>{};client.write=()=>{};client.destroy=()=>client.emit('close');
 disconnected.onClient(client);client.emit('close');
 await new Promise(resolve=>setImmediate(resolve));assert(!fs.existsSync(third));
 const closed=player('service-close');const fourth=media(closed,'STREAM00004');
 closed.cur={id:'STREAM00004',dir:fourth};
 await closed.close();assert(!fs.existsSync(fourth));
 // Cache deletion leaves saved settings and credentials in their own state folders.
 const accountFile=path.join(closed.opts.stateDir,'vk-account.json');fs.writeFileSync(accountFile,'{"token":"test-only-credential","user_id":5}');
 const fifth=media(closed,'STREAM00005');closed.cur={id:'STREAM00005',dir:fifth};
 await closed.onLine('{"cmd":"clear_cache"}');assert(fs.existsSync(accountFile));
 assert(!fs.existsSync(fifth));
 const replace=player('replace');replace.opts.fetchRetryMs=[];
 const previous=media(replace,'STREAM00006'),next=media(replace,'STREAM00007');
 replace.cur={id:'STREAM00006',dir:previous};
 let checked=false;
 replace.fetchVideo=async()=>{assert(!fs.existsSync(previous),'old movie must be removed before new disk planning');assert(fs.existsSync(next));checked=true;throw new Error('fixture stop before download');};
 await replace.play('STREAM00007','1280x720',false);assert(checked);await replace.stop('idle');
 console.log('PASS: stop, clear buffer, socket disconnect and graceful service close remove media; credentials are separate');
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>fs.rmSync(root,{recursive:true,force:true}));
