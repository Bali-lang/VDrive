'use strict';
const fs=require('fs'),path=require('path'),assert=require('assert'),crypto=require('crypto');
const root=path.resolve(__dirname,'..'),store=process.env.MGU_STORE;
if(!store)throw new Error('MGU_STORE is required');
const sources=require(path.join(store,'native/mgu-updater/js/sources'));
const reader=sources.reader({type:'usb',root:path.join(root,'dist/usb/mgu-repo/vkvideo')},{maxRepoBytes:64*1024*1024,maxBuildBytes:64*1024*1024,version:'test',net:{get(){throw new Error('USB verification must stay offline');}}});
(async()=>{
 const catalog=await reader.catalog();assert.strictEqual(catalog.components.length,2);
 for(const item of catalog.components){
  assert.strictEqual(item.version,JSON.parse(fs.readFileSync(path.join(root,'apps/maga_vkvideo/app.json'))).version);
  const bytes=await reader.artifact(item);assert.strictEqual(bytes.length,item.artifact.size);
  assert.strictEqual(crypto.createHash('sha256').update(bytes).digest('hex'),item.artifact.sha256);
 }
 assert(catalog.components.some(x=>x.id==='maga_vkvideo'&&x.kind==='app'));
 assert(catalog.components.some(x=>x.id==='maga-vkvideo-d'&&x.kind==='tool'));
 assert(!catalog.components.some(x=>x.id==='maga-vkvideo-back'),'BACK is absent from the USB repository');
 assert(catalog.components.every(x=>!Object.prototype.hasOwnProperty.call(x.requires||{},'maga-vkvideo-back')),'no component can retain BACK as a dependency');
 const source=path.join(root,'dist/maga_vkvideo/source');
 const descriptor=JSON.parse(fs.readFileSync(path.join(source,'rhmiData/application.json')));
 const entry=descriptor.application.entryPoints[0];
 const png=fs.readFileSync(path.join(source,'rhmiData/variantGroups/Common/images',entry.icon));
 assert.deepStrictEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[140,140], 'RHMI launcher icon uses the standard tile dimensions');
 console.log('PASS: actual MGU Store USB reader accepts both packages; BACK is absent from artifacts and dependencies');
})().catch(e=>{console.error(e);process.exitCode=1;});
