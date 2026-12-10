'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// Controls belong to the running service, independently of GUI focus and clocks.
const fs=require('fs'),path=require('path'),cp=require('child_process'),native=require('./audio'),Inputs=require('./wheel_inputs'),Buttons=require('./media_buttons').MediaButtons;
const MP='de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer',WHEEL=Inputs.IFACE,CENTER=Inputs.CENTER_IFACE;
function read(file){try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch(error){return null;}}
function generate(catalog,dest,oapgen){
 const db=read(catalog),g=require(oapgen).load('IFConfigGenerator'),result={};
 for(const pair of [[WHEEL,'statusSearchSwitch1'],[CENTER,'statusPushButtonSkip']]){
  const name=pair[0],field=pair[1],raw=db && db.interfaces && db.interfaces[name];
  if(!raw || !raw.fields || !raw.fields[field] || !raw.fields[field].notifier)continue;
  result[name]=g.generate(db,{proxies:{[name]:{instances:'1',attributes:{[field]:'s'}}}})[name];
 }
 fs.writeFileSync(dest,JSON.stringify(result),{mode:0o600});
}
class Controls{
 constructor(o,h){this.o=o;this.h=h;this.ready=false;this.closed=false;this.proxies=[];this.providers=new Map();this.schedule=o.nativeSchedule||native.nativeQueue();this.serial=Promise.resolve();}
 owner(){return !this.closed && this.h.owner && this.h.owner();}
 dispatch(command,owner,source){if(owner && this.owner()===owner && this.h.command)this.h.command(command,Number(String(owner).slice(String(owner).lastIndexOf(':')+1)),source);}
 authority(){
  const ready=this.providers.get(CENTER)===true;
  if(ready!==this.ready){this.ready=ready;if(this.h.authority)this.h.authority(ready);}
 }
 async descriptions(){
  if(this.o.controlDescriptions)return this.o.controlDescriptions;
  const out={};for(const name of [WHEEL,CENTER]){
   const d=read(path.join(this.o.srcGen,name.replace(/\./g,'_')+'.json'));
   const field=name===CENTER?'statusPushButtonSkip':'statusSearchSwitch1';
   if(d && d.fields && d.fields[field] && d.fields[field].event && d.fields[field].event.id)out[name]=d;
  }
  if(out[WHEEL] && out[CENTER])return out;
  const file=path.join(this.o.stateDir,'raw-controls.json');try{fs.unlinkSync(file);}catch(error){}
  await new Promise((resolve,reject)=>cp.execFile(process.execPath,[__filename,'--generate',this.o.catalog,file,this.o.oapgen],{env:{OAP_APPMGMT:this.o.appMgmt},timeout:30000,maxBuffer:4096},e=>e?reject(e):resolve()));
  return Object.assign(out,read(file)||{});
 }
 async playerProxy(){
  if(!this.playerOpening)this.playerOpening=(async()=>{
   const binding=typeof this.o.someip==='string'?require(this.o.someip):this.o.someip;
   const desc=this.o.mediaControlDescription||(await new native.Audio(this.o,{}).descriptions()).MediaPlayer;
   if(!desc)throw Error('MediaPlayer description unavailable');
   const proxy=await native.openProxy(binding,desc,'OapGenericMedia',this.schedule);
   this.proxies.push(proxy);return {desc,proxy};
  })().catch(error=>{this.playerOpening=null;throw error;});
  return this.playerOpening;
 }
 async playbackSample(){
  const target=await this.playerProxy(),fields=target.desc.fields||{};
  if(!fields.playerState || !fields.playerState.getter)return null;
  const state=native.stateName(await target.proxy.getValue('playerState',900),fields.playerState.schema);
  if(state==='PLAYER_STATE_STOP' || state==='PLAYER_STATE_PAUSE')return {playing:false,state};
  if(state!=='PLAYER_STATE_UNKNOWN' && state!=='PLAYER_STATE_PLAY')return null;
  const sample={playing:state==='PLAYER_STATE_PLAY',state};
  if(fields.currentItemPath && fields.currentItemPath.getter){
   const file=native.unwrap(await target.proxy.getValue('currentItemPath',900));
   if(typeof file!=='string')return null;
   sample.path=file;
  }
  if(sample.playing){
   if(!fields.currentItemTime || !fields.currentItemTime.getter)return null;
   const clock=native.unwrap(await target.proxy.getValue('currentItemTime',900));
   if(!clock)return null;
   sample.elapsed=clock.elapsed;sample.total=clock.total;
  }
  return sample;
 }
 abandon(){if(this.buttons)this.buttons.abandon();}
 async start(){
  if(this.started)return this.started;
  this.started=(async()=>{
   this.binding=typeof this.o.someip==='string'?require(this.o.someip):this.o.someip;
   try{
    this.defs=await this.descriptions();if(this.closed)return;
    const ctx={log:{info:this.o.log},signals:{loadConfig:name=>{if(!this.defs[name])throw new Error('No field descriptor');return this.defs[name];},watch:(...args)=>this.watch(...args)}};
    this.inputs=Inputs.watch(ctx,()=>this.owner(),(command,owner,source)=>this.dispatch(command,owner,'raw:'+source),text=>this.o.log('media input: '+text));
   }catch(error){this.o.log('media input: raw subscriptions unavailable: '+String(error.message).slice(0,160));}
   // Native file playback already owns a MediaPlayer proxy and subscription.
   // Reuse it while keeping raw wheel/panel input in the daemon, without
   // creating a second subscriber or importing any PCM playback code.
   if(this.o.forwardedButtons){this.buttons=this.o.forwardedButtons();return;}
   try{
    const target=await this.playerProxy(),desc=target.desc,proxy=target.proxy;
    if(!desc.events || !desc.events.buttonEventForward)return;
    this.buttons=new Buttons(proxy,desc,command=>this.dispatch(command,this.owner(),'native'),this.o.log);await this.buttons.attach();
   }catch(error){this.o.log('media input: native subscription unavailable: '+String(error.message).slice(0,160));}
  })().catch(error=>this.o.log('media input: '+String(error.message).slice(0,160)));
  return this.started;
 }
 async watch(iface,instance,handlers,log,options){
  const cfg=this.defs[iface];if(!cfg)throw new Error('Raw interface absent');
  const proxy=await native.openProxy(this.binding,cfg,instance,this.schedule);this.proxies.push(proxy);let stopped=false;
  const record={error:null,shutdown:()=>{stopped=true;this.providers.set(iface,false);this.authority();if(proxy.shutdown)return proxy.shutdown();}};
  for(const name of Object.keys(handlers))await proxy.subscribe({name,onReceive:value=>{
   const captured={value:this.owner()};setImmediate(()=>{if(!stopped && !this.closed)handlers[name](value,captured);});
  }});
  const update=value=>setImmediate(()=>{if(stopped||this.closed)return;this.providers.set(iface,value===true);this.authority();if(options && options.availability)options.availability(value===true);});
  if(proxy.subscribeToAvailability)await proxy.subscribeToAvailability(update);
  update(await proxy.isAvailable());return record;
 }
 enable(current,owns){
  const task=async()=>{
   await this.start();if(this.closed || !current() || !this.buttons)return;
   if(this.buttons.supported)await this.buttons.enable(current,owns);else await this.buttons.observe(current,owns);
   // The session keeps its route across manual and natural transitions. Each
   // event captures the service owner; the Player checks that generation and
   // the live route before executing it.
   if(this.buttons.active && this.buttons.active.enabled && current())this.buttons.active.current=()=>!!this.owner();
  };
  this.serial=this.serial.catch(()=>{}).then(task);return this.serial;
 }
 restore(owns){this.serial=this.serial.catch(()=>{}).then(()=>this.buttons && this.buttons.restore(owns));return this.serial;}
 async close(){this.closed=true;this.ready=false;if(this.inputs)this.inputs.close();if(this.h.authority)this.h.authority(false);}
}
module.exports={Controls};
if(require.main===module && process.argv[2]==='--generate')generate(process.argv[3],process.argv[4],process.argv[5]);
