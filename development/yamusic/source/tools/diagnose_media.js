#!/usr/bin/env node
'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// Node 8+, standalone. Only getters, availability and notifications are used.
// No daemon import, setters, methods, offers, renderer layers, or file writes.
const fs=require('fs'),path=require('path'),cp=require('child_process'),net=require('net');
const WHEEL='de.bmw.infotainment.controlelements.SteeringWheelPushButton';
const ROTARY=['statusRotarySteps','statusRotaryPress'];
const CANDIDATES=['DynamicMediaPlayer','OnlineEntertainmentApp','HmiMediaState','MediaSource','MediaPlayer'];
const READS=['playerState','currentItemMetadata','currentItemTime','playerMetadata','coverArt','trackProgress','activeSourceId','sources','tracks','trackSelection'];
const DEFAULT_ROOT='/var/opt/maga-yamusic-d/current';
function errorCode(e){return e && /^[A-Z0-9_]+$/.test(e.code||'')?e.code:'unavailable';}
function safe(value,depth){
    depth=depth||0;
    if(depth>10)return '<depth limit>';
    if(Buffer.isBuffer(value))return '<'+value.length+' bytes>';
    if(typeof value==='string')return value.length>16000?value.slice(0,16000)+' <truncated>':value;
    if(Array.isArray(value))return value.slice(0,128).map(v=>safe(v,depth+1)).concat(value.length>128?['<truncated '+value.length+'>']:[]);
    if(value && typeof value==='object'){
        const out={};Object.keys(value).slice(0,128).forEach(k=>{
            out[k]=/token|secret|password|cookie|credential|authorization|sessionkey/i.test(k)?'<redacted>':safe(value[k],depth+1);
        });return out;
    }
    return value;
}
function shape(value,depth){
    depth=depth||0;
    if(depth>6)return '<depth limit>';
    if(Buffer.isBuffer(value))return {bytes:value.length};
    if(typeof value==='string')return {type:'string',length:value.length}; // No titles, URLs, credentials.
    if(Array.isArray(value))return {length:value.length,sample:value.slice(0,3).map(v=>shape(v,depth+1))};
    if(value && typeof value==='object'){
        const out={};Object.keys(value).slice(0,40).forEach(k=>{
            out[k]=/token|secret|password|cookie|credential|authorization/i.test(k)?'<redacted>':shape(value[k],depth+1);
        });return out;
    }
    return value;
}
function rotaryValue(value,depth){
    depth=depth||0;if(depth>4)return '<depth limit>';
    if(typeof value==='number')return Number.isFinite(value)?value:null;
    if(typeof value==='string')return /^[A-Z0-9_]{1,96}$/.test(value)?value:'<string>';
    if(value && typeof value==='object' && !Array.isArray(value)){
        const out={};Object.keys(value).slice(0,4).forEach(k=>{
            if(/^(operationStepsKnurlSteeringWheel|operationPushButtonKnurlSteeringWheel|value|data)$/.test(k))out[k]=rotaryValue(value[k],depth+1);
            else out['<wrapper>']=rotaryValue(value[k],depth+1);
        });return out;
    }
    return shape(value);
}
function inspect(catalog,log){
    const interfaces=catalog.interfaces||{},types=catalog.datatypes||catalog.dataTypes||{},names=[];
    log('master.wheel',{iface:WHEEL,entry:safe(interfaces[WHEEL]||null)});
    CANDIDATES.forEach(name=>{
        const matches=Object.keys(interfaces).filter(iface=>iface.split('.').pop()===name);
        if(!matches.length)log('master.missing',{name:name});
        matches.forEach(iface=>{
            names.push(iface);const entry=interfaces[iface];
            log('master.interface',{iface:iface,entry:safe(entry)});
            // Resolve referenced type names/IDs transitively, retaining exact
            // master method/getter/setter signatures rather than src-gen flags.
            const found=new Set(),todo=[];
            function refs(node){
                if(node && typeof node==='object')Object.keys(node).forEach(k=>refs(node[k]));
                else if((typeof node==='string'||typeof node==='number') && Object.prototype.hasOwnProperty.call(types,String(node)) && !found.has(String(node))){
                    found.add(String(node));todo.push(String(node));
                }
            }
            refs(entry);
            for(let i=0;i<todo.length && i<128;i++){const name=todo[i];log('master.datatype',{iface:iface,name:name,schema:safe(types[name])});refs(types[name]);}
            if(todo.length>128)log('master.datatypes.truncated',{iface:iface,count:todo.length});
        });
    });
    return names;
}
function describe(catalog,iface,instance,generate){
    const entry=(catalog.interfaces||{})[iface];if(!entry)return null;
    const attributes={};
    const names=iface===WHEEL?ROTARY:READS;
    names.forEach(name=>{
        const field=(entry.fields||{})[name];if(!field)return;
        const flags=(iface!==WHEEL && field.getter && field.getter.id?'r':'')+
            (field.notifier && field.notifier.id?'s':'');
        if(flags)attributes[name]=flags;
    });
    if(!Object.keys(attributes).length)return null;
    return generate(catalog,{proxies:{[iface]:{instances:instance,attributes:attributes}}})[iface];
}
function instances(entry,iface){
    const preferred=/\.HmiMediaState$/.test(iface)?'HMI_CID':/\.MediaPlayer$/.test(iface)?'OapGenericMedia':'1';
    const all=Object.keys(entry.instances||{});
    return all.indexOf(preferred)>=0 || /\.(HmiMediaState|MediaSource|MediaPlayer)$/.test(iface)?[preferred]:all.slice(0,2);
}
function tick(fn){return new Promise((resolve,reject)=>setImmediate(()=>{try{resolve(fn());}catch(e){reject(e);}}));}
async function observe(binding,specs,log,wait,now){
    const proxies=[],counts={},clock=now||Date.now,start=clock();
    let stopped=false;
    try{
        // Wheel is first; callbacks observe actual notifications before any app
        // guards. Getter results are labelled separately, never counted as turns.
        for(const spec of specs){
            let p;
            try{
                const fields=spec.desc.fields||{};
                log('proxy.schema',{iface:spec.iface,instance:spec.instance,serviceId:spec.desc.serviceId,
                    instanceId:(spec.desc.instances||{})[spec.instance],fields:safe(fields)});
                p=await tick(()=>binding.buildProxy(spec.desc,spec.instance));proxies.push(p);await tick(()=>p.init());
                if(p.subscribeToAvailability)await tick(()=>p.subscribeToAvailability(on=>{
                    if(!stopped)log('proxy.availability',{iface:spec.iface,instance:spec.instance,available:!!on});
                })).catch(e=>log('proxy.availability.error',{iface:spec.iface,error:errorCode(e)}));
                for(const name of Object.keys(fields)){
                    const key=spec.iface+'/'+spec.instance+'/'+name;counts[key]=0;
                    if(fields[name].event && fields[name].event.id){
                        await tick(()=>p.subscribe({name:name,onReceive:value=>{
                            if(stopped)return;
                            const count=++counts[key];
                            if(count<=40)log(spec.iface===WHEEL?'rotary.BEFORE_GUARDS':'media.notification',
                                {field:key,ms:clock()-start,count:count,value:spec.iface===WHEEL?rotaryValue(value):shape(value)});
                        }})).catch(e=>log('proxy.subscribe.error',{field:key,error:errorCode(e)}));
                    }
                }
                let online=false;if(p.isAvailable)online=!!await tick(()=>p.isAvailable());
                log('proxy.available',{iface:spec.iface,instance:spec.instance,available:online});
                if(online)for(const name of Object.keys(fields)){
                    if(!fields[name].getter || !fields[name].getter.id)continue;
                    await tick(()=>p.getValue(name,400)).then(value=>log('media.getter',{iface:spec.iface,field:name,value:shape(value)}),
                        e=>log('media.getter.error',{iface:spec.iface,field:name,error:errorCode(e)}));
                }
            }catch(e){log('proxy.error',{iface:spec.iface,instance:spec.instance,error:errorCode(e)});}
        }
        log('window.start',{milliseconds:wait.windowMs||15000,instruction:'Turn up, turn down, then press/release the right wheel. Wire bytes are not exposed by this binding.'});
        await wait();
    }finally{
        stopped=true;log('notifications.counts',counts);
        for(const p of proxies)if(p && p.shutdown)await tick(()=>p.shutdown()).catch(()=>{});
    }
}
function leaseReport(file,now,io){
    io=io||fs;let fd;
    try{
        fd=io.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
        const st=io.fstatSync(fd),age=(now||Date.now)()-st.mtime.getTime();
        if(!st.isFile() || st.size!==20)return {valid:false,size:st.size,regular:st.isFile()};
        const bytes=Buffer.alloc(20),size=io.readSync(fd,bytes,0,20,0);
        const header=size===20 && bytes.toString('ascii',0,4)==='YMWH' && bytes.readUInt16LE(4)===1;
        const ids=[6,8,10,12].map(at=>bytes.readUInt16LE(at));
        const layout=header && [14,16,18].every(at=>bytes.readUInt16LE(at)===0) &&
            ids.every(id=>id>0 && id<65535) && ids[0]!==0xb508 && ids[2]>=0x8000 && ids[3]>=0x8000 && ids[2]!==ids[3];
        return {valid:!!layout && st.uid===0 && (st.mode&0o7777)===0o644 && age>=0 && age<700,
            uid:st.uid,mode:(st.mode&0o7777).toString(8),ageMs:age,layout:!!layout,service:ids[0],instance:ids[1],steps:ids[2],press:ids[3]};
    }catch(e){return {valid:false,error:errorCode(e)};}
    finally{if(fd!==undefined)io.closeSync(fd);}
}
function hmiReport(){
    const result=cp.spawnSync('systemctl',['show','hmi.service','-p','MainPID'],{encoding:'utf8',timeout:1000,maxBuffer:4096});
    const match=/^MainPID=(\d+)\s*$/.exec(String(result.stdout||'').trim());
    if(result.status!==0 || !match || Number(match[1])<2)return {available:false,error:errorCode(result.error)};
    const root='/proc/'+Number(match[1]),out={available:true,pid:Number(match[1])};
    try{
        const env=fs.readFileSync(root+'/environ').toString().split('\0');
        out.preloadWheelGate=env.some(s=>s.indexOf('LD_PRELOAD=')===0 && /yamusic-wheel-gate\.so(?:[ :]|$)/.test(s));
    }catch(e){out.preloadError=errorCode(e);}
    try{
        out.mappedWheelGate=fs.readFileSync(root+'/maps','utf8').split('\n').some(s=>s.indexOf('/yamusic-wheel-gate.so')>=0 && s.indexOf('(deleted)')<0);
    }catch(e){out.mapsError=errorCode(e);}
    try{
        const expected=fs.statSync('/usr/bin/HmiMain3D'),actual=fs.statSync(root+'/exe');
        out.sameHmiExecutable=expected.dev===actual.dev && expected.ino===actual.ino;
    }catch(e){out.exeError=errorCode(e);}
    out.note='LD_PRELOAD may be consumed by the hook; mapping alone does not prove input neutralization.';
    return out;
}
function rendererProbe(socketPath,log,transport){
    let input=Buffer.alloc(0),closed=false,hello=false;
    const socket=(transport||net).connect(socketPath);
    function send(value){
        const body=Buffer.from(JSON.stringify(value)),bytes=Buffer.alloc(body.length+5);
        bytes.writeUInt32LE(body.length+1,0);bytes[4]=0x4a;body.copy(bytes,5);socket.write(bytes);
    }
    socket.on('connect',()=>send({op:'hello',app:'ym_media_diag',proto:1}));
    socket.on('error',e=>{if(!closed)log('renderer.error',{error:errorCode(e)});});
    socket.on('data',data=>{
        if(closed)return;
        input=Buffer.concat([input,data]);if(input.length>512*1024){socket.destroy();return;}
        while(input.length>=5){
            const n=input.readUInt32LE(0);if(n<1 || n>256*1024){socket.destroy();return;}
            if(input.length<n+4)return;
            const type=input[4],body=input.slice(5,n+4);input=input.slice(n+4);
            if(type!==0x4a)continue;let event;try{event=JSON.parse(body.toString());}catch(e){continue;}
            if(['hello','target','layer','status','budget','error'].indexOf(event.ev)<0)continue;
            if(event.ev==='hello'){
                hello=true;log('renderer.hello',{backend:event.backend,targets:event.targets,text:event.text,preload:event.preload});
                send({op:'status'});
            }else if(event.ev==='status'){
                // The status response is diagnostic text, but avoid echoing app
                // strings. Keep only numeric slot and target readiness lines.
                const rows=String(event.text||'').split('\n');
                log('renderer.status',{slots:rows.slice(0,100).map(s=>s.match(/^slot (0x[0-9a-f]+) status (\d+)/i)).filter(Boolean).map(m=>({slot:m[1],status:Number(m[2])})),
                    targets:rows.slice(0,100).map(s=>s.match(/^target (hud|panel)\b.*?\b(shown|waiting|loaded|loading|parked|idle|unavailable|lingering|acquiring)\b/)).filter(Boolean).map(m=>({target:m[1],state:m[2]}))});
            }else{
                log('renderer.'+event.ev,{target:event.target,ref:event.ref,state:event.state,holder:['stock','foreign','this',''].indexOf(event.holder)>=0?event.holder:'unknown',
                    rendering:['verified','checking','unobservable','none'].indexOf(event.rendering)>=0?event.rendering:'unknown',disabled:event.disabled,guide_disabled:event.guide_disabled});
            }
        }
    });
    return {close:()=>{closed=true;socket.destroy();log('renderer.readiness',{hello:hello});}};
}
function parse(argv){
    const o={serviceRoot:DEFAULT_ROOT,catalog:'/etc/oap/someip/someip-interfaces.json',
        srcGen:'/usr/lib/oap-mainapp/src-gen',windowMs:15000,child:false};
    for(let i=0;i<argv.length;i++){
        const arg=argv[i];
        if(arg==='--observe'){o.child=true;continue;}
        const key={'--service-root':'serviceRoot','--catalog':'catalog','--src-gen':'srcGen','--window-ms':'windowMs'}[arg];
        if(!key || i+1>=argv.length)throw new Error('invalid arguments');
        o[key]=key==='windowMs'?Number(argv[++i]):argv[++i];
    }
    if(!Number.isInteger(o.windowMs) || o.windowMs<1000 || o.windowMs>20000 ||
        ![o.serviceRoot,o.catalog,o.srcGen].every(p=>path.isAbsolute(p)))throw new Error('invalid arguments');
    return o;
}
async function run(o,log){
    let catalog;
    const renderer=rendererProbe('/dev/shm/cluster-render/render.sock',log),specs=[];
    log('hmi.before',hmiReport());log('lease.before',leaseReport('/run/maga-yamusic-d/wheel-gate'));
    try{
        catalog=JSON.parse(fs.readFileSync(o.catalog,'utf8'));
        const names=inspect(catalog,log);
        // Absolute installed-service dependencies work when copied to /tmp.
        const generator=require(path.join(o.serviceRoot,'oapgen.js')).load('IFConfigGenerator');
        const generate=(db,manifest)=>generator.generate(db,manifest);
        [WHEEL].concat(names).forEach(iface=>{
            const entry=(catalog.interfaces||{})[iface];if(!entry)return;
            const targets=iface===WHEEL?['1']:instances(entry,iface);
            if(!targets.length)log('proxy.noInstances',{iface:iface});
            targets.forEach(instance=>{
                try{
                    const desc=describe(catalog,iface,instance,(db,manifest)=>generate(db,manifest));
                    if(desc)specs.push({iface:iface,instance:instance,desc:desc});
                }catch(e){log('descriptor.error',{iface:iface,error:errorCode(e)});}
            });
        });
        [WHEEL].concat(names).forEach(iface=>{
            try{
                const desc=JSON.parse(fs.readFileSync(path.join(o.srcGen,iface.replace(/\./g,'_')+'.json'),'utf8'));
                log('src-gen.summary',{iface:iface,serviceId:desc.serviceId,instances:desc.instances,fields:Object.keys(desc.fields||{})});
            }catch(e){log('src-gen.missing',{iface:iface});}
        });
        const binding=require('/usr/lib/someip.node');
        const wait=()=>new Promise(resolve=>setTimeout(resolve,o.windowMs));wait.windowMs=o.windowMs;
        await observe(binding,specs,log,wait);
    }finally{
        log('hmi.after',hmiReport());log('lease.after',leaseReport('/run/maga-yamusic-d/wheel-gate'));renderer.close();
    }
}
function main(argv){
    let o;try{o=parse(argv);}catch(e){console.error('Usage: node diagnose_media.js [--service-root /var/opt/maga-yamusic-d/current] [--window-ms 15000]');process.exitCode=1;return;}
    if(!o.child){
        // A blocked native addon cannot be stopped by a JS timer. Parent kill
        // bounds init, observation and shutdown together, without touching HMI.
        const result=cp.spawnSync(process.execPath,[__filename,'--observe'].concat(argv),
            {encoding:'utf8',timeout:40000,maxBuffer:2*1024*1024,killSignal:'SIGKILL'});
        if(result.stdout)process.stdout.write(result.stdout);
        if(result.error)console.error('diagnose_media: '+errorCode(result.error));
        process.exitCode=result.status===0?0:1;return;
    }
    let bytes=0;
    const log=(event,value)=>{const line=JSON.stringify({event:event,data:safe(value)})+'\n';bytes+=Buffer.byteLength(line);if(bytes<=1024*1024)process.stdout.write(line);};
    run(o,log).then(()=>{process.exitCode=0;},e=>{log('diagnostic.error',{error:errorCode(e)});process.exitCode=1;});
}
module.exports={inspect:inspect,describe:describe,observe:observe,leaseReport:leaseReport,
    shape:shape,rotaryValue:rotaryValue,parse:parse,rendererProbe:rendererProbe,main:main};
if(require.main===module)main(process.argv.slice(2));
