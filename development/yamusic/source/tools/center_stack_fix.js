'use strict';
// Temporary launcher for the installed service; original release files stay intact.
const fs=require('fs'),path=require('path'),net=require('net'),cp=require('child_process');
const service='/var/opt/maga-yamusic-d/current',saved=path.join(__dirname,'center-stack.json');
const log=message=>console.log(new Date().toISOString()+' center stack: '+message);
const iface='de.bmw.infotainment.controlelements.CenterStack',field='statusPushButtonSkip';
const codes={KEINE_AKTION:0,TASTE_SKIP_MINUS_LINKS_BETAETIGT:1,TASTE_SKIP_MINUS_RECHTS_BETAETIGT:2,SIGNAL_UNGUELTIG:3};
function prepare(){
 // Use the root-owned service source archive, never UI-owned executable code.
 const bytes=cp.execFileSync('tar',['-xOf',service+'/corresponding-source.tgz','apps/maga_yamusic/wheel.js'],{timeout:5000,maxBuffer:65536});
 const copy=path.join(__dirname,'wheel.js');fs.writeFileSync(copy,bytes,{mode:0o600});
 const Wheel=require(copy);if(typeof Wheel.watch!=='function' || Wheel.IFACE!=='de.bmw.infotainment.controlelements.SteeringWheelPushButton')throw Error('Wheel.watch unavailable');
 const db=JSON.parse(fs.readFileSync('/etc/oap/someip/someip-interfaces.json','utf8'));
 const gen=(db,m)=>require(service+'/oapgen.js').load('IFConfigGenerator').generate(db,m);
 const spec={iface:iface,instance:'1',fields:[field],reads:[],events:[]};
 const desc=require(service+'/wheel_probe.js').describe(spec,db,gen,'/usr/lib/oap-mainapp/src-gen',log);
 if(!desc || !desc.instances || !Number.isInteger(desc.instances['1']) || !desc.fields || !desc.fields[field] || !desc.fields[field].event)throw Error('CenterStack notifier unavailable');
 const schema=desc.fields[field].schema,member=schema && Array.isArray(schema.e) && schema.e.find(node=>node.n===field);
 if(!member || member.t!=='Enum' || Object.keys(codes).some(name=>!member.e || member.e[name]!==codes[name]))throw Error('Unexpected CenterStack enum');
 fs.writeFileSync(saved,JSON.stringify({wheel:copy,descriptor:desc}),{mode:0o600});
 log('prepared; no audio connection opened');
}
function start(){
 const data=JSON.parse(fs.readFileSync(saved,'utf8')),Wheel=require(data.wheel);
 const app=require(service+'/daemon.js').create(),player=app.player,queue=player.audio.schedule;
 if(typeof queue!=='function' || typeof player.wheel!=='function')throw Error('Installed service is incompatible');
 const binding=require('/usr/lib/someip.node');
 const ctx={log:{info:log},signals:{loadConfig:()=>({}),watch:async(i,n,handlers,l,opts)=>{
  const proxy=await queue(()=>binding.buildProxy(data.descriptor,'1'));
  await queue(()=>proxy.init());
  let closed=false,count=0;
  // Decode and update the old input state synchronously; only control RPCs defer.
  await queue(()=>proxy.subscribe({name:field,onReceive:value=>{
   if(closed)return;
   const raw=value && typeof value==='object'?value[field]:value;
   const code=typeof raw==='number'?raw:codes[raw];
   if(Number.isInteger(code) && code>=0 && code<=3)handlers.statusSearchSwitch1(code);
   else log('unknown input '+String(raw).slice(0,80));
  }}));
  const available=on=>{if(!closed && opts.availability)opts.availability(!!on);};
  if(proxy.subscribeToAvailability)await queue(()=>proxy.subscribeToAvailability(on=>{count++;available(on);}));
  const before=count;
  if(proxy.isAvailable){const on=await queue(()=>proxy.isAvailable());if(before===count)available(on);}
  log('statusPushButtonSkip subscribed');
  return {shutdown:()=>{closed=true;}};
 }}};
 const buttons=Wheel.watch(ctx,()=>player.state==='playing' && Number.isInteger(player.audio.connId) && player.gen+':'+player.audio.connId,
  command=>{const generation=player.gen;setImmediate(()=>{player.wheel(command,generation,'center-stack').catch(error=>log(error.message));});});
 // Refuse UI reconnects during cleanup, including with the original daemon.
 let accepting=true;
 const original=net.createServer;
 net.createServer=function(listener){return original.call(net,socket=>{if(accepting)listener(socket);else socket.destroy();});};
 let started;try{started=app.start();}finally{net.createServer=original;}
 let stopping=false;
 const close=()=>{accepting=false;buttons.close();return app.close();};
 const stop=code=>{if(stopping)return;stopping=true;close().then(()=>process.exit(code),error=>{console.error(error.stack||error);process.exit(1);});};
 const signalStop=()=>stop(0);
 ['SIGTERM','SIGINT'].forEach(signal=>process.on(signal,signalStop));
 started.catch(error=>{console.error(error.stack||error);stop(1);});
 log('temporary panel/wheel fix active');
 return {app:app,started:started,close:()=>{['SIGTERM','SIGINT'].forEach(signal=>process.removeListener(signal,signalStop));return close();}};
}
if(require.main===module){
 try{if(process.argv[2]==='--prepare')prepare();else start();}
 catch(error){console.error(error.stack||error);process.exitCode=1;}
}
module.exports={prepare:prepare,start:start};
