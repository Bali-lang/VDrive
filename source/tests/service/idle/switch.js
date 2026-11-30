'use strict';
const fs=require('fs'),path=require('path'),os=require('os'),Module=require('module'),EventEmitter=require('events'),assert=require('assert');
const src=path.resolve(__dirname,'../../..'),mode=process.argv[2]||'fg',variant=process.argv[3]||'pause',root=fs.mkdtempSync(path.join(os.tmpdir(),'vidrive-switch-'));
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const uiFile=path.join(src,'tests/test_ui.js'),unit=new Module(uiFile,module);
unit.filename=uiFile;unit.paths=Module._nodeModulePaths(path.dirname(uiFile));
unit._compile(fs.readFileSync(uiFile,'utf8')
  .replace("'./skip-input': require('../apps/maga_vkvideo/skip-input')","'./skip-input': { listen(ctx, handler){h.mediaKey=handler;return Promise.resolve();} }")
  .replace('isVisible: () => h.visible','isVisible: name => name!==\'SETTINGS\' && h.visible')
  .replace("const ctx = {","const ctx = { app:{on(n,fn){if(n==='changeVisibility')h.appVisible=v=>fn({visible:v});}},"),
  uiFile);
const h=unit.exports.harness(),core=require(path.join(src,'service/player_core'));
const daemon=require(path.join(src,'service/daemon')),lease=require(path.join(src,'service/audio_lease')),idle=require(path.join(src,'service/idle_route'));
const absoluteNow=Date.now(),calls=[],timeline=[],errors=[];
const engine={fd:process.env.VID_REVIEW_PIN?3:null,name:process.env.VID_REVIEW_PIN||null},real={};
for(const k of ['statSync','readlinkSync','readFileSync','readdirSync'])real[k]=fs[k].bind(fs);
const proc='/proc/606060/fd/';
fs.readdirSync=function(p){if(p==='/proc')return ['606060'];if(p===proc)return engine.fd===null?[]:['5'];return real.readdirSync.apply(null,arguments);};
fs.readFileSync=function(p){return p==='/proc/606060/comm'?'mediaengine\n':real.readFileSync.apply(null,arguments);};
fs.statSync=function(p){return p===proc+'5'?fs.fstatSync(engine.fd):real.statSync.apply(null,arguments);};
fs.readlinkSync=function(p){return p===proc+'5'?engine.name+(fs.existsSync(engine.name)?'':' (deleted)'):real.readlinkSync.apply(null,arguments);};
function open(f){if(engine.fd!==null)fs.closeSync(engine.fd);engine.fd=f?fs.openSync(f,'r'):null;engine.name=f;}
const d=daemon.create({root,wireguardInstalled:false,backend:async()=>({items:[{vk_id:'1_1',title:'One',duration_s:300,playable:true},{vk_id:'1_2',title:'Two',duration_s:300,playable:true}]}),player:{noSetuid:true,log:()=>{},keep:3}});
const rows=[{mainConnectionID:5,sourceID:129,sinkID:387,connectionState:'CS_CONNECTED'},{mainConnectionID:6,sourceID:1046,sinkID:1024,connectionState:'CS_CONNECTED'}];
let state='PLAYER_STATE_STOP',files=[],time={elapsed:0,total:0},seq=0,meta=[{key:'TITLE',value:{stringValue:''}}],lastPin=null;
if(engine.name){state='PLAYER_STATE_PAUSE';files=[{name:engine.name}];time={elapsed:8625,total:39168};meta=[{key:'ARTIST',value:{stringValue:'test'}},{key:'TITLE',value:{stringValue:'test'}}];lastPin=engine.name;}
function notify(k,v){idle.observe(d.opts,k,v);}
function log(n){timeline.push({n,ms:Date.now()-absoluteNow,gen:d.gen,id:d.cur && d.cur.id,state,spent:d.opts.idleSession && d.opts.idleSession.spent,confirmed:d.opts.idleSession && d.opts.idleSession.confirmed,
  held:d.audio.connId,closing:!!d.opts.borrowClosing,revoked:d.opts.nativeGrant&&d.opts.nativeGrant.revoked});}
const cc={isAvailable:async()=>true,getValue:async()=>rows,callMethod:async k=>{calls.push(k);log(k);return {amError:k==='connect'?'E_ALREADY_EXISTS':'E_OK',mainConnectionID:6};}};
const mp={getValue:async k=>{
 if(k==='playerState')return state;if(k==='currentItemPath')return files;
 if(k==='currentItemTime'){if(state==='PLAYER_STATE_PLAY')time.elapsed+=110;return Object.assign({},time);}
 if(k==='currentItemMetadata')return meta;if(k==='currentItemMetadataConfig')return ['FILE_NAME','DESCRIPTION'];return [];
},callMethod:async(k,a)=>{
 calls.push(k==='sendButtonEvent'?a.button:k);log(k==='sendButtonEvent'?a.button:k);
 if(k==='playFile'){
    open(a.path);lastPin=a.path;files=[{name:a.path}];meta=[{key:'ARTIST',value:{stringValue:'test'}},{key:'TITLE',value:{stringValue:'test'}}];
    time={elapsed:200,total:39168};state='PLAYER_STATE_PLAY';seq++;
    notify('currentItemPath',files);notify('currentItemMetadata',meta);notify('playerState',state);
 }else if(k==='sendButtonEvent' && a.button==='STOP'){
    if(variant==='immediate'){open(null);files=[];meta=[];time={elapsed:0,total:0};state='PLAYER_STATE_STOP';}
    else{state='PLAYER_STATE_PAUSE';time={elapsed:8625,total:39168};}
    notify('playerState',state);notify('currentItemPath',files);
 }
 return {EntError:'OK'};
}};
d.audio.mp=mp;d.audio.cc=cc;d.opts.routeNotifications=true;lease.observe(d.opts,rows);d.ready=Promise.resolve();
d.spawnYtdec=()=>{};d.killYtdec=()=>{};d.toYtdec=()=>{};d.sendExtras=()=>{};d.stopFetch=async()=>{};
d.fetchVideo=async(id,dir)=>{for(const p of [path.dirname(dir),dir])if(!fs.existsSync(p))fs.mkdirSync(p);fs.writeFileSync(path.join(dir,'audio.head.m4a'),'sealed-fragment-'+id);fs.writeFileSync(path.join(dir,'meta.json'),JSON.stringify({title:id,duration_s:300,height:360}));return 39168;};
const event=[];
const client=new EventEmitter();client.setEncoding=()=>{};client.destroy=()=>{};client.write=line=>{const ev=JSON.parse(line);event.push(ev);if(ev.ev==='error')errors.push(ev.msg);h.emit(ev);return true;};
d.onClient(client);d.backgroundButtons.selected=async()=>({id:'VK',revision:d.backgroundButtons.revision});
async function send(cmd){return d.onLine(JSON.stringify(cmd));}
async function key(direction,target){
   const prevEd=seq,was=d.gen;h.mediaKey(direction);
   const command=h.commands[h.commands.length-1];
   if(command.cmd!==(mode==='bg'?'background_skip':direction))throw Error('wrong UI command '+JSON.stringify(command));
   log('UI '+direction);await send(command);
   const end=Date.now()+8500;
   while(Date.now()<end && !(d.state==='error'||(d.gen>was && seq>prevEd && d.state==='playing' && d.cur.id===target)))await wait(10);
   log(d.state);
}
(async()=>{
 await send({cmd:'feed',which:'home'});const items=event.find(e=>e.ev==='feed').items;
 h.press('video:'+items[0].id);await send(h.last('play'));log('first completed');
 assert.strictEqual(d.state,'playing',JSON.stringify(errors));assert.strictEqual(seq,1);
 if(mode==='bg'){h.appVisible(false);await send({cmd:'background_view',value:'hidden'});}
 if(mode==='tile'){h.actions.play(items[1],true);await send(h.last('play'));log('tile switch');}
 else await key('next',items[1].id);
 if(d.state==='playing')await key('previous',items[0].id);
 if(d.opts.borrowClosing)await d.opts.borrowClosing;
 const result={version:core.VERSION,mode,variant,calls,timeline,errors,lastPinExists:lastPin&&fs.existsSync(lastPin),fdOpen:engine.fd!==null,final:d.state};
 assert.strictEqual(result.final,'playing',JSON.stringify(errors));
 assert.strictEqual(seq,3,JSON.stringify(calls));
 assert.deepStrictEqual(calls.filter(k=>['connect','playFile','STOP','disconnect'].includes(k)),['connect','playFile','playFile','playFile']);
 console.log('PASS '+mode+' NEXT/PREV with BMW STOP yielding '+variant);
})().catch(e=>{console.error(e.stack);process.exitCode=1;}).then(()=>{open(null);require('child_process').execFileSync('rm',['-rf','--',root]);});
