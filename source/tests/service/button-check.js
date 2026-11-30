'use strict';
// Saved device generator output + catalogue setter omitted by the read-only observer.
const assert=require('assert'),path=require('path'),fs=require('fs'),os=require('os'),EventEmitter=require('events');
const root=path.join(__dirname,'../..');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vk-buttons-test-'));
const desc=require('./device-button-contract.json');
const MediaButtons=require(path.join(root,'service/media_buttons')).MediaButtons;
const create=require(path.join(root,'service/daemon')).create;
const sleep=()=>new Promise(r=>setImmediate(r));
const f=desc.fields.configureButtonEventForwarding, e=desc.events.buttonEventForward;
assert.deepStrictEqual([desc.serviceId,desc.instances.OapGenericMedia,f.getter.id,f.setter.id,e.id,e.groups],[45122,40,520,536,33544,[106]]);
const values=f.schema.e.e;
let callback,encoded=[];
const sdkBoundary={
 subscribe(spec){assert.strictEqual(spec.name,'buttonEventForward');callback=spec.onReceive;},
 getValue(name){assert.strictEqual(name,'configureButtonEventForwarding');return encoded.slice();},
 setValue(name,value){assert.strictEqual(name,'configureButtonEventForwarding');encoded=value.map(s=>{assert(Object.prototype.hasOwnProperty.call(values,s));return values[s];});}
};
async function test(){
 const sent=[];
 const buttons=new MediaButtons(sdkBoundary,desc,cmd=>sent.push(cmd),()=>{});
 await buttons.attach();await buttons.enable(()=>true,async()=>true);
 assert.deepStrictEqual(encoded,[6,5]);
 callback({button:6,action:0});callback({button:6,action:0});
 await buttons.restore(async()=>true);await buttons.enable(()=>true,async()=>true);
 callback({button:6,action:0});callback({button:6,action:1});callback({button:'ITEM_NEXT',action:'PRESS'});
 callback({button:'ITEM_NEXT',action:'RELEASE'});callback({button:'ITEM_PREV',action:'PRESS'});
 callback({button:5,action:1});callback({button:5,action:1});
 assert.deepStrictEqual(sent,['next','next','previous']);
 const {Audio}=require(path.join(root,'service/player_core'));
 for(const reply of [{amError:'E_ALREADY_EXISTS',mainConnectionID:43},{amError:'E_OK'}]){
    const foreignCalls=[];
    const audio=new Audio({log:()=>{}},{});
    audio.cc={isAvailable:()=>true,getValue:async()=>[],callMethod:async k=>{foreignCalls.push(k);return reply;}};
    audio.mp={callMethod:async k=>foreignCalls.push(k)};
    let refused;
    try{await audio.play('ours.m4a');}catch(error){refused=error.unownedRoute;}
    assert.strictEqual(refused,true);await audio.release();assert.deepStrictEqual(foreignCalls,['connect']);
 }
 const d=create({root:dir,wireguardInstalled:false,backend:async()=>[],player:{noSetuid:true,log:()=>{}}});
 d.audio.release=async()=>{};d.rc.off=()=>{};d.prune=()=>{};d.setState=state=>{d.state=state;};
 const A='AAAAAAAAAAA',B='BBBBBBBBBBB',C='CCCCCCCCCCC';
 d.fetchVideo=async()=>{throw Error('local fixture');};d.ytdlpSoon=()=>{};d.opts.fetchRetryMs=[];
 await d.play(A,'640x360',false,0,360,[],null,[A,B,A,C],2);
 assert.strictEqual(d.queueIndex,2);
 d.cur={id:A,gen:d.gen,rect:'640x360'};d.state='playing';d.videoOn=true;
 let target;
 d.play=async(id,rect,fill,at,q,skip,restore,items,index)=>{target={id,index};};
 const client=new EventEmitter();client.setEncoding=()=>{};client.write=()=>{};client.destroy=()=>{};
 d.onClient(client);client.emit('close');await sleep();
 assert.strictEqual(d.client,null);assert.strictEqual(d.state,'playing');assert.strictEqual(d.videoOn,false);
 d.onMediaButton('next');assert.deepStrictEqual(target,{id:C,index:3});
 await d.onLine('{"cmd":"stop"}');assert.strictEqual(d.state,'idle');
 console.log('PASS captured descriptor, enum numeric and named action, held press across track setup, release/repress, duplicate queue ID/index, background socket close and explicit stop');
}
test().catch(e=>{console.error(e);process.exitCode=1;});
