'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// PCM uses the ordinary OAP media source, not a phone projection source.
const fs=require('fs'),path=require('path'),cp=require('child_process'),native=require('./audio'),U=require('./util');
const CC='org.genivi.am.commandinterface.CommandControl',SOURCE=1046,SINK=1024;
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function rows(value){if(Array.isArray(value))return value;if(value && typeof value==='object'){const key=Object.keys(value).find(k=>Array.isArray(value[k]));if(key)return value[key];}return [];}
function connected(row){return row && (row.connectionState==='CS_CONNECTED' || row.connectionState===2);}
function disconnected(row){return row && (row.connectionState==='CS_DISCONNECTED' || row.connectionState===4);}
function disconnecting(row){return row && (row.connectionState==='CS_DISCONNECTING' || row.connectionState===3);}
function identity(pid){try{const stat=fs.readFileSync('/proc/'+pid+'/stat','utf8');return fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim()+':'+stat.slice(stat.lastIndexOf(')')+2).split(' ')[19];}catch(error){return null;}}
function validId(id){return Number.isInteger(id) && id>0 && id<65536;}
function generate(catalog,dest,oapgen){
 const db=JSON.parse(fs.readFileSync(catalog,'utf8'));
 if(!db.interfaces[CC])throw new Error('AudioManager unavailable');
 const descriptors=require(oapgen).load('IFConfigGenerator').generate(db,{proxies:{[CC]:'*'}});
 fs.writeFileSync(dest,JSON.stringify(descriptors),{mode:0o600});
}
class Route{
 constructor(options){this.o=options;this.schedule=options.nativeSchedule||native.nativeQueue();this.connId=null;this.birth=0;this.ownership=0;this.requestedId=null;this.watching=false;this.cc=null;this.source=null;this.sink=null;this.file=path.join(options.stateDir,options.routeLeaseFile||'pcm-route.json');this.transition=Promise.resolve();}
 async descriptions(){
  if(this.o.pcmDescriptions)return this.o.pcmDescriptions;
  let partial;
  try{const d=JSON.parse(fs.readFileSync(path.join(this.o.srcGen,CC.replace(/\./g,'_')+'.json'),'utf8'));
   if(d.methods && d.methods.getListMainSources && d.methods.getListMainSinks){
    if(d.events&&d.events.volumeChanged)return {[CC]:d};
    partial=d;
   }
  }catch(error){/* Generate from this car's own catalogue. */}
  if(partial&&!fs.existsSync(this.o.catalog))return {[CC]:partial};
  const file=path.join(this.o.stateDir,'pcm-interfaces.json');try{fs.unlinkSync(file);}catch(error){}
  try{
   await new Promise((resolve,reject)=>cp.execFile(process.execPath,[__filename,'--generate',this.o.catalog,file,this.o.oapgen],
    {env:{OAP_APPMGMT:this.o.appMgmt},timeout:60000,maxBuffer:8192},error=>error?reject(U.error('Прошивка не предоставила медиаканал OAP.','AUDIO_INTERFACE')):resolve()));
   const generated=JSON.parse(fs.readFileSync(file,'utf8'));
   if(!partial)return generated;
   const full=generated[CC];
   if(full&&full.serviceId===partial.serviceId&&JSON.stringify(full.version)===JSON.stringify(partial.version)&&
      full.instances&&partial.instances&&full.instances['1']===partial.instances['1']){
    const events=Object.assign({},partial.events);
    for(const name of ['volumeChanged','sinkMuteStateChanged'])if(!events[name]&&full.events&&full.events[name])events[name]=full.events[name];
    const eventGroups=Object.assign({},partial.eventGroups,{events:Object.assign({},full.eventGroups&&full.eventGroups.events,partial.eventGroups&&partial.eventGroups.events)});
    return {[CC]:Object.assign({},partial,{events,eventGroups})};
   }
  }catch(error){if(!partial)throw error;}
  if(this.o.log)this.o.log('native volume: complete CommandControl description unavailable; playback methods retained');
  return {[CC]:partial};
 }
 async init(){
  if(this.initializing)return this.initializing;if(this.cc)return;
  this.initializing=(async()=>{
   const descriptions=await this.descriptions(),binding=typeof this.o.someip==='string'?require(this.o.someip):this.o.someip;
   this.ccDescription=descriptions[CC];this.cc=await native.openProxy(binding,this.ccDescription,'1',this.schedule);
   const end=Date.now()+5000;while(!await this.cc.isAvailable()){if(Date.now()>end)throw U.error('AudioManager не отвечает.','AUDIO_UNAVAILABLE');await delay(50);}
   await this.watch();
  })().catch(error=>{this.cc=null;throw error;});
  try{return await this.initializing;}finally{this.initializing=null;}
 }
 async connections(){
  const d=this.ccDescription,reply=d.fields && d.fields.listOfMainConnections && d.fields.listOfMainConnections.getter?
   await this.cc.getValue('listOfMainConnections',2000):await this.cc.callMethod('getListMainConnections',{},2000);
  const fields=reply && typeof reply==='object'?Object.keys(reply).filter(key=>Array.isArray(reply[key])):[];
  const list=Array.isArray(reply)?reply:fields.length===1?reply[fields[0]]:null;
  if(!list || reply.amError!==undefined && ['E_OK',0].indexOf(reply.amError)<0 ||
     !list.every(row=>row && validId(row.mainConnectionID) && validId(row.sourceID) && validId(row.sinkID) && row.connectionState!==undefined))
   throw U.error('BMW не подтвердил список медиаканалов.','AUDIO_ROUTE_STATE');
  return list;
 }
 // The firmware broadcasts listOfMainConnections. A foreign connection on our own
 // source/sink is a request for the shared media source: yield instead of fighting.
 async watch(){
  if(this.watching || !this.cc || typeof this.cc.subscribe!=='function')return;
  this.watching=true;
  try{
   // A notification may carry only the changed rows, so read the whole list before acting.
   await this.cc.subscribe({name:'listOfMainConnections',onReceive:()=>this.recheck()});
  }catch(error){this.watching=false;if(this.o.log)this.o.log('route notifications: '+String(error.code||error.message||error).slice(0,140));}
 }
 recheck(){
  if(this.rechecking)return;this.rechecking=true;
  setTimeout(()=>{
   this.rechecking=false;
   if(!this.watching || this.connId===null&&!this.onIdleActivity || !this.cc)return;
   Promise.resolve().then(()=>this.connections()).then(list=>{if(this.connId===null&&this.onIdleActivity&&list.some(row=>(row.sourceID===this.source||row.sinkID===this.sink)&&[1,2,'CS_CONNECTED','CS_CONNECTING'].includes(row.connectionState)))this.onIdleActivity(list);this.inspect(list);}).catch(error=>{
    if(this.o.log)this.o.log('route notifications: read failed '+String(error&&(error.code||error.message)||error).slice(0,140));
   });
  },80);
 }
 inspect(list){
  if(!Array.isArray(list) || this.connId===null || !validId(this.source) || !validId(this.sink))return;
  const foreign=list.filter(row=>row && validId(row.mainConnectionID) && row.mainConnectionID!==this.connId &&
   row.sourceID===this.source && row.sinkID===this.sink &&
   (connected(row) || row.connectionState==='CS_CONNECTING' || row.connectionState===1));
  if(!foreign.length){this.requestedId=null;return;}
  const id=foreign[0].mainConnectionID;if(this.requestedId===id)return;this.requestedId=id;
  if(this.o.log)this.o.log('route release request: another application asked for '+this.source+'/'+this.sink+' (connection '+id+')');
  if(this.onRequest)Promise.resolve().then(()=>this.onRequest(id)).catch(()=>{});
 }
 matches(row,id){return row && row.mainConnectionID===(id===undefined?this.connId:id) && row.sourceID===this.source && row.sinkID===this.sink;}
 exclusive(task){const next=this.transition.then(task);this.transition=next.catch(()=>{});return next;}
 connect(current,options){return this.exclusive(()=>this.acquire(current,options));}
 saveLease(id){U.write(this.file,{connection:id,pid:process.pid,identity:identity(process.pid),source:this.source,sink:this.sink},0o600);}
 active(all){return all.filter(row=>row && row.sourceID===this.source && !disconnected(row));}
 async released(id,current){
  const end=Date.now()+(this.o.routeReleaseWaitMs||5000);
  while(!current || current()){
   const all=await this.connections();
   if(!all.some(row=>this.matches(row,id) && !disconnected(row)))return true;
   if(Date.now()>=end)return false;
   await delay(this.o.routePollMs||50);
  }
  return false;
 }
 async settled(current){
  const end=Date.now()+(this.o.routeReleaseWaitMs||5000);
  while(current()){
   const all=await this.connections(),active=this.active(all);
   if(!active.length || !active.every(disconnecting))return all;
   if(Date.now()>=end)throw U.error('BMW ещё освобождает медиаканал. Повторите запуск.','AUDIO_RELEASING');
   await delay(this.o.routePollMs||50);
  }
  return null;
 }
 // Only an explicit native Play may displace the shared OAP -> Front route.
 // Snapshot the candidates once: a new contender is not chased by another sweep.
 async takeSource(existing,current){
  const candidates=this.active(existing);
  if(candidates.some(row=>row.sinkID!==this.sink))throw U.error('Медиаканал OAP используется другим выходом.','AUDIO_BUSY');
  for(const candidate of candidates){
   if(!current())return null;
   const fresh=await this.connections();if(!current())return null;
   if(this.active(fresh).some(row=>!candidates.some(old=>this.matches(row,old.mainConnectionID))))
    throw U.error('Другое приложение уже запросило медиаканал. Повторите Play.','AUDIO_BUSY');
   const row=fresh.find(row=>this.matches(row,candidate.mainConnectionID)&&!disconnected(row));
   if(!row)continue;
   if(!disconnecting(row)){
    const reply=await this.cc.callWhen('disconnect',{mainConnectionID:row.mainConnectionID},3000,current);
    if(!current())return null;
    if(!reply || reply.amError!==undefined && ['E_OK',0,'E_NON_EXISTENT',8].indexOf(reply.amError)<0)
     throw U.error('BMW не освободил занятый медиаканал.','AUDIO_RELEASING');
   }
   if(!await this.released(row.mainConnectionID,current)){
    if(!current())return null;
    throw U.error('BMW ещё освобождает медиаканал. Повторите Play.','AUDIO_RELEASING');
   }
  }
  const fresh=await this.connections();if(!current())return null;
  if(this.active(fresh).length)throw U.error('Медиаканал уже занят новым запросом. Повторите Play.','AUDIO_BUSY');
  return fresh;
 }
 async acquire(current,options){
  if(this.uncertain&&(!options||options.takeover!==true))throw U.error('BMW не подтвердил состояние медиаканала.','AUDIO_FOCUS_UNKNOWN');
  await this.init();if(!current())return;if(this.connId!==null && await this.owns())return;
  const sources=rows(await this.cc.callMethod('getListMainSources',{},2000)),sinks=rows(await this.cc.callMethod('getListMainSinks',{},2000));if(!current())return;
  const source=sources.find(s=>s && /^OAPGenericMedia$/i.test(s.name)),sink=sinks.find(s=>s && s.name==='MediaSink_Front');
  if(!source || !sink || !validId(source.sourceID) || !validId(sink.sinkID))throw U.error('В прошивке нет совместимого медиаканала OAP.','AUDIO_UNSUPPORTED');
  this.source=source.sourceID;this.sink=sink.sinkID;
  let existing=await this.settled(current);if(!existing || !current())return;
  if(options&&options.takeover===true)this.uncertain=false;
  const active=this.active(existing);
  if(active.length){
   const lease=U.read(this.file,{}),self=identity(process.pid),ours=active.length===1 && this.matches(active[0],lease.connection) && lease.source===this.source && lease.sink===this.sink && Number.isInteger(lease.pid) && lease.pid>0 && typeof lease.identity==='string' && self && lease.identity.split(':')[0]===self.split(':')[0];
   if(ours && lease.pid===process.pid && lease.identity===self && connected(active[0])){this.connId=lease.connection;return;}
   if(options&&typeof options.borrowIdle==='function'&&active.length===1&&this.matches(active[0],active[0].mainConnectionID)&&
      connected(active[0])&&await options.borrowIdle(active[0].mainConnectionID,current)&&current()){
    this.connId=active[0].mainConnectionID;this.borrowedIdle=true;this.birth++;this.uncertain=false;this.saveLease(this.connId);return;
   }
   // The numeric connection from a dead process can now belong to another application.
   if(!options || options.takeover!==true)throw U.error('Медиаканал занят другим приложением.','AUDIO_BUSY');
   existing=await this.takeSource(existing,current);if(!existing || !current())return;
  }
  if(!current())return;
  this.uncertain=true;
  const epoch=this.ownership,reply=await this.cc.callWhen('connect',{sourceID:this.source,sinkID:this.sink},5000,current);
  if(epoch!==this.ownership || !reply && !current()){this.uncertain=false;return;}
  if(reply && reply.amError!==undefined && ['E_OK',0].indexOf(reply.amError)<0)this.uncertain=false;
  if(reply && reply.amError==='E_ALREADY_EXISTS')throw U.error('Медиаканал занят другим приложением.','AUDIO_BUSY');
  if(!reply || ['E_OK',0].indexOf(reply.amError)<0)throw U.error('BMW не подключил потоковый звук OAP.','AUDIO_CONNECT');
  const id=reply.mainConnectionID;if(!validId(id) || existing.some(row=>row.mainConnectionID===id && !disconnected(row)))throw U.error('BMW не подтвердил новое соединение OAP.','AUDIO_CONNECT');
  this.connId=id;this.borrowedIdle=false;this.birth++;this.uncertain=false;this.requestedId=null;this.saveLease(id);
  const end=Date.now()+5000;while(current() && !await this.owns()){if(Date.now()>end)throw U.error('Медиаканал OAP не подключился.','AUDIO_CONNECT');await delay(50);}
  // A cancelled PCM start is drained by the player. Its release checks the native
  // decoder before touching this ID, including a connect reply received after hide.
 }
 async lost(id){
  if(id==null || id!==this.connId)return false;
  const all=await this.connections();
  return id===this.connId && !all.some(row=>this.matches(row,id) && connected(row));
 }
 async owns(){
  if(this.connId===null || !this.cc)return false;
  try{
   const all=await this.connections(),owned=all.some(row=>this.matches(row) && connected(row));
   const reason=owned?'':JSON.stringify({expected:{connection:this.connId,source:this.source,sink:this.sink},actual:all.filter(row=>row && (row.sourceID===this.source || row.sinkID===this.sink))}).slice(0,700);
   if(reason && reason!==this.lastRejection && this.o.log)this.o.log('media controls: route ownership rejected '+reason);this.lastRejection=reason;return owned;
  }catch(error){if(this.o.log)this.o.log('media controls: route read failed '+String(error.message).slice(0,160));return false;}
 }
 abandon(){
  ++this.ownership;const id=this.connId;this.connId=null;this.requestedId=null;
  const lease=U.read(this.file,{});
  if(lease.pid===process.pid && lease.connection===id)try{fs.unlinkSync(this.file);}catch(error){}
 }
 release(allowed,verify){return this.exclusive(()=>this.releaseOwned(allowed,verify));}
 async releaseOwned(allowed,verify){
  const id=this.connId,epoch=this.ownership,owned=()=>epoch===this.ownership && this.connId===id,current=()=>owned() && (!allowed || allowed());if(id===null || !this.cc)return;
  let all;try{all=await this.connections();}catch(error){return;}
  if(all.some(row=>this.matches(row,id) && !disconnected(row))){
   try{
    if(verify&&!await verify())return;
    if(!current())return;
    if(!all.some(row=>this.matches(row,id) && disconnecting(row))){
     const reply=await this.cc.callWhen('disconnect',{mainConnectionID:id},3000,current);
     if(!reply)return;
    }
    if(!await this.released(id,owned))return;
   }catch(error){return;}
  }
  if(!owned())return;this.connId=null;
  const lease=U.read(this.file,{});if(lease.pid===process.pid && lease.connection===id)try{fs.unlinkSync(this.file);}catch(error){}
 }
}
module.exports={Route,SOURCE,SINK};
if(require.main===module && process.argv[2]==='--generate')generate(process.argv[3],process.argv[4],process.argv[5]);
