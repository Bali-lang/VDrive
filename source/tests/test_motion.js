'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),vm=require('vm');
let start,event,render,lastState,moving=true,commands=[],video=[],drops=[];
class Connection {constructor(log,handler){event=handler;}connect(){event({ev:'connected'});}send(m){commands.push(m);return true;}}
const context={
 ui:{onClick(){},onVisible(){},onFocus(){},isVisible(){return true;},image(){},open(){}},
 settings:{get(){return '480';},set(){}},log:{warn(){},error(){}},
 background(){},hideButton(){},onPageFocus(){},onBack(){},onLayout(){},
 canvas(){return {};},loop(name,fps,fn){render=fn;},
 display:{gpu:{native:true,video(id,file){video.push(file);},dropVideo(id){drops.push(id);}}}
};
const dependencies={
 fs:{statSync(){return {isFile:()=>true,ino:123};}},
 './kit/mgu':{run(spec){start=spec.start;}},
 './kit/parked':{watch(){return {moving:()=>moving};}},
 './kit/record':{setImage(){}},
 './view':{draw(cv,state){lastState=state;return cv;},decoderRect(){return '1280x502';}},
 './connection':{Connection:Connection},
 './selected-source':require('../apps/maga_vkvideo/selected-source'),
 './skip-input':require('../apps/maga_vkvideo/skip-input'),
 './speller':{spell(){return Promise.resolve(null);}}
};
const source=fs.readFileSync(path.join(__dirname,'../apps/maga_vkvideo/main.js'),'utf8');
vm.runInNewContext(source,{require:n=>{assert(n in dependencies,n);return dependencies[n];},Buffer:Buffer,process:{env:{}},setTimeout:setTimeout,clearTimeout:clearTimeout,console:console});
start(context);
event({ev:'account',network:'direct'});
event({ev:'feed',which:'home',items:[],error:'DNS unavailable'});
render();assert.strictEqual(lastState.error,'DNS unavailable');
const feedCount=commands.filter(x=>x.cmd==='feed').length;
event({ev:'account',network:'wireguard'});
assert.strictEqual(commands.filter(x=>x.cmd==='feed').length,feedCount+1);
assert.strictEqual(lastState.error,'');
event({ev:'opened',item:{id:'wY4JROc2qjH',title:'Тест'}});
event({ev:'state',state:'playing',id:'wY4JROc2qjH'});
render();assert.strictEqual(video.length,0);assert(commands.some(x=>x.cmd==='video'&&x.on===false));
moving=false;render();assert.strictEqual(video.pop(),'/dev/shm/mgu-video-vkvideo0');assert(commands.some(x=>x.cmd==='video'&&x.on===true));
const before=drops.length;moving=true;render();assert(drops.length>before);assert.strictEqual(commands.filter(x=>x.cmd==='video').pop().on,false);
console.log('PASS: unknown/moving speed blocks video, parked video appears, movement drops the renderer layer');
