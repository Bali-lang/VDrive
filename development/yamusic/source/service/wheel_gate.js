'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// Lease for the HMI-only rotary filter. Schema and IDs come from this firmware.
const fs=require('fs'),path=require('path'),cp=require('child_process'),U=require('./util');
const IFACE='de.bmw.infotainment.controlelements.SteeringWheelPushButton';
function encode(d){
 const steps=d && d.fields && d.fields.statusRotarySteps,press=d && d.fields && d.fields.statusRotaryPress;
 function member(field,name,type){return field && field.schema && field.schema.t==='Struct' && Array.isArray(field.schema.e) && field.schema.e.length===1 && field.schema.e[0].n===name && field.schema.e[0].t===type;}
 if(!member(steps,'operationStepsKnurlSteeringWheel','UInt8') || !member(press,'operationPushButtonKnurlSteeringWheel','Enum') || press.schema.e[0].w!==1)throw new Error('Unsupported rotary schema');
 const valuesByName=press.schema.e[0].e||{};
 // Firmware uses both spellings. The native filter still needs the exact
 // neutral/pressed wire values; do not accept an unfamiliar enum by position.
 if(!(valuesByName.INITSKEINE_BETAETIGUNG===0 || valuesByName.INIT__S__KEINE_BETAETIGUNG===0) || valuesByName.RAENDELRAD_GEDRUECKT!==1)throw new Error('Unsupported rotary schema');
 const values=[d.serviceId,d.instances && d.instances['1'],steps.event && steps.event.id,press.event && press.event.id];
 if(values.some(v=>!Number.isInteger(v)||v<=0||v>=65536) || values[2]===values[3])throw new Error('Invalid rotary IDs');
 const b=Buffer.alloc(20);b.write('YMWH');b.writeUInt16LE(1,4);values.forEach((v,i)=>b.writeUInt16LE(v,6+i*2));return b;
}
function generate(catalog,dest,oapgen){
 const db=JSON.parse(fs.readFileSync(catalog,'utf8'));
 const desc=require(oapgen).load('IFConfigGenerator').generate(db,{proxies:{[IFACE]:{instances:'1',attributes:{statusRotarySteps:'s',statusRotaryPress:'s'}}}})[IFACE];
 fs.writeFileSync(dest,encode(desc),{mode:0o600});
}
class WheelGate{
 constructor(o){
  this.o=o;this.file=o.wheelGateFile||'/run/maga-yamusic-d/wheel-gate';this.renderer=false;this.available=false;this.active=false;this.closed=false;this.busy=false;this.lastProbe=0;this.reason='starting';
  this.timer=setInterval(()=>this.update(),200);if(this.timer.unref)this.timer.unref();
  this.schema=this.load().catch(e=>{this.reason='schema: '+String(e.message||e).slice(0,150);this.o.log('HUD wheel gate: '+this.reason);return null;});
 }
 async load(){
  if(this.o.wheelGateDescription)return encode(this.o.wheelGateDescription);
  try{return encode(JSON.parse(fs.readFileSync(path.join(this.o.srcGen,IFACE.replace(/\./g,'_')+'.json'),'utf8')));}catch(error){}
  const file=path.join(this.o.stateDir,'wheel-gate-schema.bin');try{fs.unlinkSync(file);}catch(error){}
  await new Promise((resolve,reject)=>cp.execFile(process.execPath,[__filename,'--generate',this.o.catalog,file,this.o.oapgen],{env:{OAP_APPMGMT:this.o.appMgmt},timeout:60000,maxBuffer:8192},e=>e?reject(new Error('Rotary schema unavailable')):resolve()));
  const bytes=fs.readFileSync(file);if(bytes.length!==20 || bytes.toString('ascii',0,4)!=='YMWH')throw new Error('Invalid rotary schema');return bytes;
 }
 probe(){
  if(this.o.wheelGateProbe)return this.o.wheelGateProbe();
  return new Promise(resolve=>cp.execFile('systemctl',['show','hmi.service','-p','MainPID'],{timeout:1500,maxBuffer:4096},(error,out)=>{
   if(error){this.reason='HMI query failed '+String(error.code||'');return resolve(false);}const m=/^MainPID=(\d+)\s*$/.exec(String(out).trim());if(!m || Number(m[1])<=1){this.reason='HMI process unavailable';return resolve(false);}
   try{const loaded=fs.readFileSync('/proc/'+m[1]+'/maps','utf8').split('\n').some(line=>line.indexOf('/yamusic-wheel-gate.so')>=0 && line.indexOf('(deleted)')<0);if(!loaded)this.reason='HMI wheel filter is not loaded';resolve(loaded);}catch(e){this.reason='HMI mapping read failed';resolve(false);}
  }));
 }
 clear(){this.active=false;try{fs.unlinkSync(this.file);}catch(error){}}
 async update(){
  if(this.closed || this.busy)return;this.busy=true;
  try{
   const schema=await this.schema;if(!schema || this.closed){this.clear();return;}
   if(Date.now()-this.lastProbe>2000){
    this.lastProbe=Date.now();const value=!!await this.probe();
    if(value!==this.available){this.available=value;this.o.emit({ev:'hud_gate',available:value});}
   }
   const p=this.o.player(),eligible=()=>!this.closed && this.available && this.renderer && p && p.state==='playing';
   if(!eligible()){this.clear();if(p && p.state==='playing')this.report(this.available?'HUD renderer is not ready':this.reason);return;}
   const gen=p.gen;if(!await p.audio.ownsConnection() || !eligible() || gen!==p.gen){this.clear();this.report('audio ownership not confirmed');return;}
   const temp=this.file+'.tmp-'+process.pid;fs.writeFileSync(temp,schema,{mode:0o644});fs.chmodSync(temp,0o644);fs.renameSync(temp,this.file);this.active=true;this.report('active');
  }catch(error){this.clear();}finally{this.busy=false;}
 }
 report(text){if(text!==this.reported){this.reported=text;this.o.log('HUD wheel gate: '+text);}}
 setRenderer(on){this.renderer=on===true;if(!this.renderer)this.clear();this.update();}
 close(){this.closed=true;this.available=false;clearInterval(this.timer);this.clear();}
}
module.exports={WheelGate,encode};
if(require.main===module && process.argv[2]==='--generate')generate(process.argv[3],process.argv[4],process.argv[5]);
