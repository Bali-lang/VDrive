'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// MediaPlayer button forwarding uses this firmware's generated schema. Only
// next/previous are forwarded: forwarding STOP also intercepts our own STOP.
const NAMES=['ITEM_NEXT','ITEM_PREV'];
function bounded(promise){return new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('media buttons timed out')),3500);Promise.resolve(promise).then(value=>{clearTimeout(timer);resolve(value);},error=>{clearTimeout(timer);reject(error);});});}
function enumSpec(schema,wanted,path){
 path=path||[];if(!schema||typeof schema!=='object')return null;
 if(schema.t==='Enum' && schema.e && wanted.every(k=>Number.isInteger(schema.e[k])))return {path:path,values:schema.e};
 const children=Array.isArray(schema.e)?schema.e:[schema.e];
 for(const child of children){if(!child||typeof child!=='object')continue;const found=enumSpec(child,wanted,path.concat(schema.t==='Struct' && child.n?[child.n]:[]));if(found)return found;}
 return null;
}
function valueAt(value,spec){
 if(spec)for(const name of spec.path){
  while(value && typeof value==='object' && !Array.isArray(value) && !(name in value) && Object.keys(value).length===1)value=value[Object.keys(value)[0]];
  if(!value||typeof value!=='object')return undefined;value=value[name];
 }
 for(let i=0;i<4 && value && typeof value==='object' && !Array.isArray(value);i++){
  const keys=Object.keys(value);if(keys.length!==1)break;value=value[keys[0]];
 }
 if(typeof value==='number' && spec)return Object.keys(spec.values).find(name=>spec.values[name]===value);
 return value;
}
function list(value,spec){
 while(value && typeof value==='object' && !Array.isArray(value) && Object.keys(value).length===1)value=value[Object.keys(value)[0]];
 if(!Array.isArray(value))return null;
 const result=value.map(x=>valueAt(x,spec));return result.every(x=>typeof x==='string')?result:null;
}
function wrap(names,value){return names.reduceRight((inner,n)=>({[n]:inner}),value);}
function same(a,b){
 if(!Array.isArray(a)||!Array.isArray(b)||a.length!==b.length)return false;
 const left=a.slice().sort(),right=b.slice().sort();return left.every((v,i)=>v===right[i]);
}
class MediaButtons{
 static supports(description){return new MediaButtons({setValue:()=>{}},description,()=>{},()=>{}).supported;}
 constructor(proxy,description,send,log){
  this.proxy=proxy;this.send=send;this.log=log;this.active=null;this.held=new Set();this.received=0;
  const field=description && description.fields && description.fields.configureButtonEventForwarding;
  const event=description && description.events && description.events.buttonEventForward;
  this.button=enumSpec(event && event.schema,NAMES);
  this.action=enumSpec(event && event.schema,['PRESS','RELEASE']);
  let array=field && field.schema;this.arrayPath=[];
  while(array && array.t==='Struct' && Array.isArray(array.e) && array.e.length===1){
   array=array.e[0];this.arrayPath.push(array.n);
  }
  this.config=field && field.getter && field.getter.id>0 && field.setter && field.setter.id>0 &&
   array && /^Array/.test(array.t) && enumSpec(array.e,NAMES);
  this.supported=!!(this.config && this.button && this.action && event && typeof proxy.setValue==='function');
 }
 async attach(){
  if(!this.supported){this.log('media buttons: forwarding unavailable in generated MediaPlayer descriptor');return;}
  try{await bounded(this.proxy.subscribe({name:'buttonEventForward',onReceive:value=>this.receive(value)}));this.subscribed=true;this.log('media buttons: buttonEventForward subscribed');}
  catch(error){this.supported=false;this.log('media buttons: subscription failed');}
 }
 write(values){return bounded(this.proxy.setValue('configureButtonEventForwarding',wrap(this.arrayPath,values.map(v=>wrap(this.config.path,v))),2500));}
 async enable(current,owns){
  if(!this.supported||!this.subscribed||this.displaced||!current())return;
  try{
   const prior=list(await bounded(this.proxy.getValue('configureButtonEventForwarding',2500)),this.config);
   if(!prior){this.log('media buttons: unrecognised forwarding list');return;}
   if(!current() || (owns && !await owns()) || !current())return;
   if(this.active){
    if(same(prior,this.active.applied)){
     this.active.current=current;this.active.enabled=true;return;
    }
    if(this.active.enabled || !same(prior,this.active.prior)){
     this.active=null;this.displaced=true;this.log('media buttons: configuration changed by another owner');return;
    }
   }
   const active={prior:prior,applied:prior.concat(NAMES.filter(key=>!prior.includes(key))),current:current};
   this.active=active;
   await this.write(active.applied);
   const actual=list(await bounded(this.proxy.getValue('configureButtonEventForwarding',2500)),this.config);
   this.log('media buttons: forwarding readback requested='+JSON.stringify(active.applied)+' actual='+JSON.stringify(actual));
   if(!same(actual,active.applied)){this.log('media buttons: forwarding readback mismatch');return;}
   if(this.active!==active || !current() || (owns && !await owns()) || !current())return;
   active.enabled=true;this.log('media buttons: native next/previous forwarding enabled; readback verified');
  }catch(error){this.log('media buttons: forwarding setup failed: '+error.message);}
 }
 receive(value){
  const button=valueAt(value,this.button);
  const action=this.action?valueAt(value,this.action):null;
  this.received++;
  if(this.received<=40){
   let raw;try{raw=JSON.stringify(value);}catch(error){raw='unserializable';}
   this.log('media buttons: event '+this.received+' button='+String(button).slice(0,80)+' action='+String(action).slice(0,80)+' raw='+String(raw).replace(/[\r\n]/g,' ').slice(0,400));
  }else if(this.received===41)this.log('media buttons: raw event logging limited to first 40 events');
  if(action==='RELEASE'){
   if(this.held.delete(button))return;
   else if(NAMES.indexOf(button)>=0 && this.ignored!=='release'){
    this.ignored='release';this.log('media buttons: ignored '+button+' release without matching press');
   }
   return;
  }
  const active=this.active;
  if(NAMES.indexOf(button)<0){if(active && active.enabled)this.log('media buttons: ignored unrecognised event');return;}
  if(action!=='PRESS' || this.held.has(button))return;
  this.held.add(button);
  if(!active||!active.enabled||!active.current()){
   const reason=!active||!active.enabled?'forwarding inactive':'playback generation inactive';
   if(this.ignored!==reason)this.log('media buttons: ignored '+button+' '+reason);
   this.ignored=reason;return;
  }
  this.ignored=null;
  this.log('media buttons: native '+button);
  this.send(button==='ITEM_NEXT'?'next':'previous');
 }
 async prepareRestore(){
  const active=this.active;this.abandon();
  if(!active)return null;
  try{
   const now=list(await bounded(this.proxy.getValue('configureButtonEventForwarding',650)),this.config);
   return same(now,active.applied)?()=>this.write(active.prior):null;
  }catch(e){return null;}
 }
 async restore(owns){
  const active=this.active;this.abandon();
  if(!active)return;
  try{
   const now=list(await bounded(this.proxy.getValue('configureButtonEventForwarding',2500)),this.config);
   if(same(now,active.applied) && (!owns || await owns()))await this.write(active.prior);
  }catch(error){this.log('media buttons: forwarding restore unavailable');}
 }
 abandon(){this.active=null;this.displaced=false;}
}
module.exports={MediaButtons:MediaButtons,enumSpec:enumSpec};
