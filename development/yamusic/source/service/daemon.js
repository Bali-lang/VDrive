'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
const fs=require('fs'),path=require('path'),net=require('net'),cp=require('child_process'),crypto=require('crypto');
const U=require('./util'),Bridge=require('./bridge').Bridge,Account=require('./account').Account,Player=require('./player').Player;
const Offline=require('./offline').Offline;
const NativePlayer=require('./native_player').NativePlayer;
const ImageQueue=require('./image_queue').ImageQueue;
const WheelGate=require('./wheel_gate').WheelGate;
const WarmCache=require('./warm_cache').WarmCache;
const SocketWriter=require('./socket_writer').SocketWriter;

const VERSION='1.0.0';
// The artwork directory is private to this daemon. Recover its LRU order from
// mtimes once after restart; accepted reads and atomic writes then maintain it.
function artworkIndex(directory){
    let order=null;
    return {
        touch(file){
            if(order){order.delete(file);order.add(file);}
        },
        written(file){
            try{
                if(!order){
                    const entries=fs.readdirSync(directory).filter(name=>/^[a-f0-9]{64}\.rgba$/.test(name))
                        .map(name=>path.join(directory,name))
                        .map(pathname=>({path:pathname,time:fs.lstatSync(pathname).mtime.getTime()}));
                    entries.sort((a,b)=>a.time-b.time);
                    order=new Set(entries.map(entry=>entry.path));
                }
                this.touch(file);
                while(order.size>Math.floor(100*1048576/230400)){
                    const oldest=order.values().next().value;
                    U.remove(oldest);order.delete(oldest);
                }
            }catch(error){order=null;throw error;}
        },
        reset(){order=null;}
    };
}
function create(options){
    const o=Object.assign({root:'/var/opt/maga-yamusic-d',socket:'/run/maga-yamusic-d/ctl.sock',log:text=>console.log(new Date().toISOString()+' '+text)},options||{});
    o.stateDir=path.join(o.root,'state');o.cacheDir=path.join(o.root,'cache');
    [o.root,o.stateDir,o.cacheDir,path.join(o.root,'conf')].forEach(dir=>U.mkdir(dir,dir===o.stateDir?0o700:0o711));
    fs.chmodSync(o.stateDir,0o700);
    const configFile=path.join(o.root,'conf/config.json'),settings=U.read(configFile,{network:'direct'});
    if(settings.network!=='wireguard')settings.network='direct';
    const nativeFiles=o.engine==='native';
    if(['nq','lossless'].indexOf(settings.quality)<0)settings.quality=nativeFiles?'lossless':'nq';
    const clients=new Set(),uiClients=new Set(),writers=new Map(),coverCache=new Map(),covers=new Map(),images=new Set(),trustedTracks=new Map(),coverAnnounced=new Set();
    const artworkDir=path.join(o.root,'artwork');U.mkdir(artworkDir,0o700);
    const diskArtwork=artworkIndex(artworkDir);
    let artworkRevision=0,server,closing=false,closePromise,disconnectTimer,player,offline,wheelGate,warm,warmTimer,warmBusy=false,warmPausedUntil=0;const imageQueue=new ImageQueue(),warmFailures=new Map();
    const credentialWaiters=new Map();
    let missingArtworkId=null,audioChannel=null;
    const Trace=require('./trace'),writeTrace=require('./trace_sink').create(o.stateDir);
    const diagnostics=new Trace.Trace({component:'service',version:VERSION,write:o.diagnosticWrite||writeTrace,
        terminal:text=>{try{fs.writeSync(2,'YAD_DIAG '+text+'\n');}catch(ignore){}}});
    function diagnosticState(){
        const audio=player&&player.audio,route=audio&&audio.manager;
        return Object.assign(Trace.memory(),{gen:player&&player.gen,state:player&&player.state,index:player&&player.index,
            count:player&&player.items.length,elapsed:player&&player.elapsed,total:player&&player.total,
            opening:!!(player&&player.opening),downloads:player&&player.downloads.size,clients:uiClients.size,
            conn:audio&&audio.connId,source:route&&route.source,sink:route&&route.sink,
            confirmed:!!(audio&&audio.confirmed),pathKnown:!!(audio&&audio.pathKnown)});
    }
    function diagnostic(event,fields,error){diagnostics.record(event,Object.assign(diagnosticState(),fields),error);}
    let diagnosticPlayer='';
    diagnostic('start');
    const diagnosticTimer=setInterval(()=>diagnostic('heartbeat'),30000);if(diagnosticTimer.unref)diagnosticTimer.unref();
    const bridge=new Bridge(o);
    // Publish our isolated UID before the first request so mgu-uplink can
    // apply its per-UID network rules while the interface is opening.
    if(!o.noSetuid)try{bridge.identity();}catch(error){o.log(error.message);}
    function emit(value,coverPriority){
        if(value.ev==='player'){
            const signature=value.generation+'|'+value.state+'|'+value.index;
            if(signature!==diagnosticPlayer){diagnosticPlayer=signature;diagnostic('player',{gen:value.generation,state:value.state,index:value.index});}
            const missing=value.item && !value.item.cover && /^\d{1,24}$/.test(value.item.id)?String(value.item.id):null;
            if(missing && missing!==missingArtworkId)o.log('current artwork no-url track='+missing);
            missingArtworkId=missing;
        }
        if(wheelGate && value.ev==='player')wheelGate.update();
        if(value.ev==='account')trustedTracks.clear();
        if(value.ev==='account' && player)player.stop(true).catch(error=>o.log('account playback reset: '+error.message));
        if(value.ev==='account' && offline)Promise.resolve(offline.changedAccount()).catch(error=>o.log('account downloads reset: '+error.message));
        if(o.emit)o.emit(value);
        const text=JSON.stringify(value)+'\n';
        writers.forEach(writer=>writer.send(value,text,coverPriority));
    }
    const rawCall=async(method,args,owner)=>{
        const serial=account.serial;
        let value;
        try{
            const request=Object.assign({},args,{settings:settings});
            value=await (o.backend?o.backend(method,request,owner):bridge.run(method,request,owner));
        }catch(error){
            if(['download','flac_prepare','segment','wave'].indexOf(method)>=0)diagnostic('failure',{stage:'backend',method},error);
            if(closing || serial!==account.serial)throw U.error('Запрос отменён.','CANCELLED');
            throw error;
        }
        if(!closing && serial===account.serial && ['browse','tracks','wave'].indexOf(method)>=0 && value && Array.isArray(value.items))value.items.forEach(item=>{
            if(item && item.type==='track' && /^\d{1,24}$/.test(String(item.id))){trustedTracks.delete(String(item.id));trustedTracks.set(String(item.id),item);}
        });
        while(trustedTracks.size>3000)trustedTracks.delete(trustedTracks.keys().next().value);
        return value;
    };
    function cancel(owner){
        const waiting=credentialWaiters.get(owner);if(waiting)waiting.forEach(guard=>{guard.cancelled=true;});
        bridge.cancel(owner);if(o.cancel)o.cancel(owner);
    }
    const account=new Account({stateDir:o.stateDir,emit:emit,call:rawCall,cancel:cancel});
    if(o.streaming||nativeFiles)warm=new WarmCache({root:o.root,cacheDir:o.cacheDir,python:o.python,limitBytes:o.warmCacheLimit,freeBytes:o.freeBytes,
        account:()=>Object.assign({},account.snapshot(),{serial:account.serial})});
    function historyFile(){const uid=account.saved && String(account.saved.uid);return uid && /^\d{1,24}$/.test(uid)?path.join(o.stateDir,'search-history-'+uid+'.json'):null;}
    function history(){const file=historyFile(),value=file && U.read(file,[]);return Array.isArray(value)?value.filter(x=>typeof x==='string').slice(0,5):[];}
    function rememberSearch(query){const file=historyFile(),text=String(query||'').trim().slice(0,300);if(!file || !text)return;const items=[text].concat(history().filter(x=>x!==text)).slice(0,5);U.write(file,items,0o600);emit({ev:'search_history',items:items});}
    function cacheBytes(dir){
        let bytes=0;fs.readdirSync(dir||o.cacheDir).forEach(name=>{const file=path.join(dir||o.cacheDir,name);try{const st=fs.lstatSync(file);if(st.isFile())bytes+=st.size;else if(st.isDirectory())bytes+=cacheBytes(file);}catch(e){if(e.code!=='ENOENT')throw e;}});
        if(!dir){if(warm)bytes+=warm.bytes();fs.readdirSync(artworkDir).filter(n=>/^[a-f0-9]{64}\.rgba$/.test(n)).forEach(n=>{try{bytes+=fs.statSync(path.join(artworkDir,n)).size;}catch(e){}});}
        return bytes;
    }
    function wireproxyAvailable(){return new Promise((resolve,reject)=>{
        const socket=net.connect({host:'127.0.0.2',port:1065});let done=false;
        const end=error=>{if(done)return;done=true;socket.destroy();error?reject(error):resolve();};
        socket.setTimeout(1200,()=>end(new Error('timeout')));socket.once('connect',()=>end());socket.once('error',end);
    });}
    function downloaded(args){
        if(args.section!=='search')return Object.assign({},offline.browse(args.page),{section:args.section});
        const text=String(args.q||'').trim().toLocaleLowerCase(),items=[];
        if(text){let page=0,more=true;while(more){const result=offline.browse(page++);more=result.more;result.items.forEach(item=>{if((item.title+' '+item.artist).toLocaleLowerCase().indexOf(text)>=0)items.push(item);});}}
        const page=Math.max(0,Math.floor(Number(args.page)||0)),start=page*30;
        return {section:'search',page:page,more:start+30<items.length,title:'Поиск в скачанном',items:items.slice(start,start+30),offline:true};
    }
    async function call(method,args,owner){
        const requestSerial=account.serial;
        args=Object.assign({},args);
        if(['download','stream'].indexOf(method)>=0 && trustedTracks.has(String(args.id)))args.verifiedTrack=trustedTracks.get(String(args.id));
        if(method==='browse' && offline && (args.section==='downloads' ||
            (offline.preferences().mode==='offline' && ['liked','search'].indexOf(args.section)>=0)))return downloaded(args);
        if(offline && offline.preferences().mode==='offline' && ['browse','like','dislike','wave','download','stream','liked_ids','tracks','feedback','thumbnail'].indexOf(method)>=0)
            throw U.error('В офлайн-режиме доступны скачанные треки.','OFFLINE');
        if(['browse','like','dislike','wave','feedback','download','stream','liked_ids','tracks'].indexOf(method)>=0){
            const serial=account.serial,guard={cancelled:false};
            let waiting=credentialWaiters.get(owner);
            if(!waiting){waiting=new Set();credentialWaiters.set(owner,waiting);}waiting.add(guard);
            try{
                args.credentials=await account.credentials();
                if(closing || serial!==account.serial || guard.cancelled)throw U.error('Запрос отменён.','CANCELLED');
            }finally{waiting.delete(guard);if(!waiting.size)credentialWaiters.delete(owner);}
        }
        const result=await rawCall(method,args,owner);
        if(closing || requestSerial!==account.serial)throw U.error('Запрос отменён.','CANCELLED');
        if(warm && method==='browse' && args.section==='liked')warm.catalogue(Number(args.page)||0,result);
        return result;
    }
    offline=new Offline({root:o.root,cacheDir:o.cacheDir,account:()=>Object.assign({},account.snapshot(),{serial:account.serial}),
        call:call,cancel:cancel,emit:emit,log:o.log,cacheArtwork:cacheArtwork,quality:()=>settings.quality,
        uid:()=>o.noSetuid?(process.getuid()||0):bridge.identity(),
        busy:()=>!!(player && (player.state==='loading' || player.downloads.size || player.opening))});
    const audioOptions=Object.assign({someip:'/usr/lib/someip.node',srcGen:'/usr/lib/oap-mainapp/src-gen',catalog:'/etc/oap/someip/someip-interfaces.json',
        appMgmt:'/usr/lib/oap-mainapp/src/AppManagement/AppManagement.js',oapgen:path.join(__dirname,'oapgen.js'),
        someipGenCmd:[process.execPath,path.join(__dirname,'audio.js'),'--someip-gen'],stateDir:o.stateDir,etcDir:'/etc',availWaitMs:5000,log:o.log,diagnostic},o.audioOptions||{});
    const PlayerType=nativeFiles?NativePlayer:o.streaming?require('./stream_player').StreamPlayer:Player;
    player=new PlayerType({cacheDir:o.cacheDir,audioOptions:audioOptions,audio:o.audio,pcmOptions:o.pcmOptions,emit:emit,call:call,cancel:cancel,offline:offline,warmCache:warm,
        scope:()=>account.saved?String(account.saved.uid)+':'+account.serial:'signed-out:'+account.serial,
        uid:()=>o.noSetuid?(process.getuid()||0):bridge.identity(),log:o.log,quality:()=>settings.quality,diagnostic,
        prepareArtwork:item=>item && item.cover?cover(item.cover,item.cover,true):Promise.resolve(),
        handoff:o.handoff||(()=>Promise.resolve())});
    if(nativeFiles&&(!o.noSetuid||o.audioChannel))audioChannel=require('./audio_ownership').install(player,Object.assign({python:o.python},o.audioChannel||{}));
    if((o.streaming||nativeFiles) && (!o.noSetuid || o.wheelGateOptions))wheelGate=new WheelGate(Object.assign({},audioOptions,o.wheelGateOptions||{},{player:()=>player,emit,log:o.log}));
    fs.readdirSync(o.cacheDir).forEach(name=>U.remove(path.join(o.cacheDir,name)));
    async function warmTick(){
        if(!warm||warmBusy||closing||!clients.size||Date.now()<warmPausedUntil||offline.preferences().mode==='offline'||
            account.snapshot().plus===false||['idle','paused'].indexOf(player.state)<0||player.downloads.size||player.opening||offline.active)return;
        const scope=warm.scope(),quality=settings.quality,item=warm.candidates(quality).find(i=>(warmFailures.get(scope+':'+i.id+':'+quality)||0)<Date.now());
        if(!item)return;warmBusy=true;
        try{
            if(!await warm.spaceFor((quality==='lossless'?80:24)*1048576))return;
            if(scope!==warm.scope()||closing||Date.now()<warmPausedUntil||['idle','paused'].indexOf(player.state)<0)return;
            trustedTracks.set(item.id,item);
            await player.file(item.id,quality,{background:true,item:item});
            const job=Array.from(player.downloads.values()).find(j=>j.key===player.fileKey(item.id,quality));
            if(job)await job.promise;
            if(scope===warm.scope() && !closing)await cacheArtwork(item);
        }catch(error){if(error.code!=='CANCELLED'){warmFailures.set(scope+':'+item.id+':'+quality,Date.now()+60000);o.log('collection cache: '+String(error.code||'ERROR'));}}
        finally{warmBusy=false;player.trim();}
    }
    if(warm){warmTimer=setInterval(()=>warmTick().catch(e=>o.log('collection cache: '+String(e.code||e.message).slice(0,120))),2000);if(warmTimer.unref)warmTimer.unref();}
    function hello(){return {ev:'hello',version:VERSION,account:account.snapshot(),auth:account.state(),player:player.snapshot(),network:settings.network,quality:settings.quality,availableQualities:['nq','lossless'],audioEngine:nativeFiles?'native':o.streaming?'pcm':'native',offline:offline.snapshot(),cacheBytes:cacheBytes(),searchHistory:history(),hudWheelGate:!!(wheelGate && wheelGate.available)};}
    async function cacheArtwork(item){
        if(!item || !item.cover || closing)return;
        try{await cover(item.cover,item.cover,true,0,true);}
        catch(error){if(!closing)o.log('cached artwork: '+String(error.code||'COVER'));}
    }
    async function cover(id,url,prefetch,priority,cacheOnly){
        if(typeof id!=='string' || id.length>1800 || typeof url!=='string' || url.length>1800)return;
        const file=path.join(artworkDir,crypto.createHash('sha256').update(url).digest('hex')+'.rgba');
        let data=coverCache.get(url);
        if(!data){
            let fd;
            try{
                fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
                const st=fs.fstatSync(fd);
                if(st.isFile() && st.size===230400){const bytes=Buffer.alloc(230400);let at=0,n;while(at<bytes.length && (n=fs.readSync(fd,bytes,at,bytes.length-at,at)))at+=n;if(at===bytes.length)data=bytes;}
            }catch(error){/* cache miss or interrupted write */}finally{if(fd!==undefined)fs.closeSync(fd);}
        }
        if(data){coverCache.delete(url);coverCache.set(url,data);while(coverCache.size>64)coverCache.delete(coverCache.keys().next().value);try{const now=new Date();fs.utimesSync(file,now,now);diskArtwork.touch(file);}catch(e){}}
        if(!data){
            priority=player && player.item() && player.item().cover===url?2:priority===2?2:prefetch?0:1;
            const ownerFor=value=>'cover-'+(value===2?'current':value===1?'visible':'ahead')+'-'+crypto.createHash('sha256').update(url).digest('hex').slice(0,16);
            if(covers.has(url)){
                const task=covers.get(url);if(priority>task.priority){const old=task.owner;task.priority=priority;task.owner=ownerFor(priority);bridge.promote(old,task.owner);}
                data=await task.promise;
            }
            else{
                if(covers.size>=24)throw U.error('Загрузка обложек занята.','BUSY');
                const task={priority:priority,owner:ownerFor(priority),revision:artworkRevision};
                const job=(async()=>{
                    const jpeg=await call('thumbnail',{url:url},task.owner);
                    if(closing)throw U.error('Приложение закрыто.','CANCELLED');
                    // A JPEG decoder may use 64MiB itself. Keep one decoder in
                    // flight alongside the MP3 worker inside the 256MiB cgroup.
                    const decode=imageQueue.run(()=>{
                        if(closing)throw U.error('Приложение закрыто.','CANCELLED');
                        return new Promise((resolve,reject)=>{
                        const opts={stdio:['pipe','pipe','pipe'],env:{},cwd:'/'},uid=o.noSetuid?(process.getuid()||0):bridge.identity();
                        if(process.getuid()===0 && !o.noSetuid){opts.uid=uid;opts.gid=uid;}
                        const child=cp.spawn(process.execPath,[o.imageWorker||path.join(__dirname,'image_worker.js')],opts);images.add(child);
                        const chunks=[];let size=0,detail='';const timer=setTimeout(()=>child.kill('SIGKILL'),8000);
                        child.stderr.on('data',part=>{if(detail.length<300)detail+=String(part).slice(0,300-detail.length);});
                        child.stdout.on('data',part=>{chunks.push(part);size+=part.length;if(size>230400)child.kill('SIGKILL');});
                        child.on('error',error=>{clearTimeout(timer);images.delete(child);reject(U.error('Не запущен декодер обложки: '+String(error.code||'SPAWN'),'COVER_RUNTIME'));});
                        child.on('close',code=>{clearTimeout(timer);images.delete(child);code===0 && size===230400?resolve(Buffer.concat(chunks,size)):reject(U.error('Декодер обложки: '+(detail.replace(/[^\x20-\x7e]/g,' ').slice(0,160)||'exit '+code+' bytes '+size),'COVER_DECODE'));});
                        child.stdin.on('error',()=>{});child.stdin.end(jpeg);
                        });
                    },task);
                    const rgba=await decode;
                    if(closing || task.revision!==artworkRevision)throw U.error('Загрузка обложки отменена.','CANCELLED');
                    if(coverCache.size>=64)coverCache.delete(coverCache.keys().next().value);
                    coverCache.set(url,rgba);
                    const temp=file+'.tmp-'+process.pid;
                    try{
                        fs.writeFileSync(temp,rgba,{mode:0o600,flag:'wx'});fs.renameSync(temp,file);
                        diskArtwork.written(file);
                    }catch(error){try{fs.unlinkSync(temp);}catch(ignored){/* optional persistent cache */}}
                    return rgba;
                })();
                task.promise=job;covers.set(url,task);try{data=await job;}finally{if(covers.get(url)===task)covers.delete(url);}
            }
        }
        if(!closing && !cacheOnly && (!prefetch || !coverAnnounced.has(url))){
            const delivery=player&&player.item()&&player.item().cover===url?2:priority===2?2:prefetch?0:1;
            const encoded=data.toString('base64');
            emit({ev:'cover',id:id,w:240,h:240,rgba:encoded},delivery);
            if(id===url){coverAnnounced.add(url);if(coverAnnounced.size>128)coverAnnounced.delete(coverAnnounced.values().next().value);}
            return encoded;
        }
    }
    function releaseAudio(){
        if(player.volumePause)player.volumePause.cancel();
        return player.releaseForHandoff?player.releaseForHandoff():player.stop(false);
    }
    async function command(msg,reply,fromUi){
        if(msg&&Trace.clean({command:msg.cmd}).command)diagnostic('action',{command:msg.cmd});
        if(audioChannel&&msg&&['play','resume','toggle','next','previous','queue_play','hud_select','wave'].indexOf(msg.cmd)>=0)audioChannel.userIntent(()=>!closing);
        if(closing)throw U.error('Приложение закрыто.','CANCELLED');
        if(!msg || typeof msg.cmd!=='string')throw U.error('Некорректная команда.','BAD_REQUEST');
        if(player.volumePause&&['play','wave','pause','resume','toggle','seek','next','previous','queue_play','stop','release_audio','logout'].includes(msg.cmd))player.volumePause.cancel();
        switch(msg.cmd){
        case 'hello':emit(hello());emit(Object.assign({ev:'auth'},account.state()));player.queue();break;
        case 'controls_report':o.log('steering wheel: '+String(msg.text||'').replace(/[\r\n]/g,' ').slice(0,160));break;
        case 'hud_renderer':if(wheelGate)wheelGate.setRenderer(msg.available);break;
        case 'auth_start':return account.start();
        case 'auth_poll':return account.poll();
        case 'auth_cancel':account.cancel();break;
        case 'logout':
            account.logout();['browse','player','feedback'].forEach(cancel);return player.stop(true);
        case 'browse':{
            const serial=account.serial,cached=warm&&msg.section==='liked'&&offline.preferences().mode!=='offline'?warm.browse(Number(msg.page)||0):null;
            if(cached)emit(Object.assign({},cached,{ev:'browse',rid:msg.rid}));
            const result=await call('browse',{section:msg.section,page:msg.page,id:msg.id,q:msg.q,kind:msg.kind},'browse');
            if(!closing && serial===account.serial){
                if(msg.section==='search')rememberSearch(msg.q);emit(Object.assign({},result,{ev:'browse',rid:msg.rid}));
                (result.items||[]).slice(0,12).forEach(item=>{if(item.cover)cover(item.cover,item.cover,true).catch(()=>{});});
            }break;
        }
        case 'play':{
            const c=msg.context,context=c && ['liked','playlist','album','artist','search','downloads'].indexOf(c.section)>=0?
                {section:c.section,title:String(c.title||'').slice(0,500),id:String(c.id||'').slice(0,60),q:String(c.q||'').slice(0,300),kind:c.kind,page:Math.max(0,Math.floor(Number(c.page)||0)),more:c.more===true}:null;
            return player.play(Array.isArray(msg.items)?msg.items:[],msg.index,null,context);
        }
        case 'wave':{
            const stopping=player.stop(true),gen=player.gen,serial=account.serial;await stopping;
            if(gen!==player.gen || serial!==account.serial || closing)return;
            player.state='loading';player.emit();let result,items;
            try{
                result=await call('wave',{seed:msg.seed||''},'player');
                items=result && Array.isArray(result.items)?result.items.filter(item=>player.valid(item)):[];
                if(!items.length)throw U.error('Моя волна не вернула доступные треки.','QUEUE_EMPTY');
            }catch(e){
                if(gen!==player.gen || serial!==account.serial || closing)return;
                player.state='error';player.error=e.message;player.emit();throw e;
            }
            if(gen!==player.gen || serial!==account.serial || closing)return;
            call('feedback',{session:result.session,batch:result.batch,event:'radioStarted'},'feedback').catch(()=>{});
            return player.play(items,0,{session:result.session,batch:result.batch});
        }
        case 'release_audio':
            await releaseAudio();
            if(reply && typeof msg.rid==='string')reply({ev:'audio_released',rid:msg.rid});
            // A handoff client asks for the channel with stop/stop-style release:
            // always confirm the idle state, whoever asked.
            if(reply && msg.rid===undefined)reply({ev:'state',state:'idle'});
            return;
        case 'pause':return o.streaming?releaseAudio():player.pause();
        case 'resume':return player.resume();
        case 'toggle':return o.streaming && ['playing','loading'].indexOf(player.state)>=0?releaseAudio():player.toggle();
        case 'seek':return player.seek(msg.ms);
        case 'next':if(msg.origin!=='wheel')o.log('media controls: screen next');return msg.origin==='wheel'?player.wheel('next',msg.generation):player.next(true);
        case 'previous':if(msg.origin!=='wheel')o.log('media controls: screen previous');return msg.origin==='wheel'?player.wheel('previous',msg.generation):player.previous();
        case 'queue_play':return player.queuePlay(msg.index);
        case 'hud_turn':return player.hudTurn(msg.delta,msg.generation);
        case 'hud_select':return player.hudSelect(msg.index,msg.id,msg.revision,msg.generation);
        case 'queue_add':return player.add(Array.isArray(msg.items)?msg.items:[],msg.where);
        case 'queue':player.queue();break;
        case 'stop':{
            // A foreign player asks through the standard handoff socket: fall silent,
            // keep the queue and confirm the idle state, otherwise the requester waits
            // 5.5 s and reports the channel as busy. The UI keeps plain stop semantics.
            await (fromUi?player.stop(true):releaseAudio());
            if(reply)reply({ev:'state',state:'idle'});
            return;
        }
        case 'clear_cache':
            warmPausedUntil=Date.now()+60000;await player.stop(true);if(warm)warm.clear();artworkRevision++;covers.forEach(task=>cancel(task.owner));covers.clear();coverCache.clear();coverAnnounced.clear();diskArtwork.reset();
            fs.readdirSync(artworkDir).filter(n=>/^[a-f0-9]{64}\.rgba$/.test(n)).forEach(n=>U.remove(path.join(artworkDir,n)));
            emit({ev:'cache',cleared:true,usedBytes:cacheBytes()});break;
        case 'cache_status':emit({ev:'cache',usedBytes:cacheBytes()});break;
        case 'offline_configure':{const mode=offline.preferences().mode;await offline.configure({enabled:msg.enabled,mode:msg.mode,limitMb:msg.limitMb});if(mode!==offline.preferences().mode)player.prepareChanged(true);break;}
        case 'offline_sync':return offline.syncLikes();
        case 'offline_add':return offline.add(Array.isArray(msg.items)?msg.items:[]);
        case 'offline_remove':return offline.remove(msg.id);
        case 'offline_clear':return offline.clear();
        case 'shuffle':player.shuffle=msg.on===true;player.prepareChanged(true);player.emit();break;
        case 'repeat':if(['off','all','one'].indexOf(msg.mode)<0)throw U.error('Некорректный режим повтора.','BAD_REQUEST');player.repeat=msg.mode;player.prepareChanged(false);player.emit();break;
        case 'like':{
            const serial=account.serial,result=await call('like',{id:msg.id,on:msg.on===true},'browse');
            if(serial!==account.serial || closing)return;
            player.items.forEach(item=>{if(item.id===result.id)item.liked=result.on;});emit(Object.assign({ev:'liked'},result));player.emit();
            if(offline.preferences().enabled)Promise.resolve(offline.syncLikes()).catch(error=>o.log('offline likes sync: '+error.message));break;
        }
        case 'dislike':{
            const serial=account.serial,gen=player.gen,result=await call('dislike',{id:msg.id,on:msg.on===true},'browse');
            if(serial!==account.serial || closing)return;
            if(result.on)player.items.forEach(item=>{if(item.id===result.id)item.liked=false;});
            emit(Object.assign({ev:'disliked'},result));player.emit();
            if(result.on && gen===player.gen && player.item() && player.item().id===result.id)return player.next(true);
            break;
        }
        case 'quality':
            if(['nq','lossless'].indexOf(msg.quality)<0)throw U.error('Неизвестное качество.','BAD_REQUEST');
            settings.quality=msg.quality;U.write(configFile,settings,0o600);player.prepareChanged(false);emit({ev:'quality',quality:settings.quality});break;
        case 'network':
            if(['direct','wireguard'].indexOf(msg.mode)<0)throw U.error('Неизвестное подключение.','BAD_REQUEST');
            if(msg.mode==='wireguard'){try{await wireproxyAvailable();}catch(e){emit({ev:'network',mode:settings.network,error:'WireGuard сейчас недоступен'});break;}}
            settings.network=msg.mode;U.write(configFile,settings,0o600);emit({ev:'network',mode:settings.network});break;
        case 'cover':return cover(msg.id,msg.url,false,msg.priority==='current'?2:1).catch(error=>{
            if(closing || error.code==='CANCELLED')return;
            const tag=crypto.createHash('sha256').update(String(msg.url||'')).digest('hex').slice(0,10);
            o.log('cover '+tag+' failed: '+String(error.code||'COVER')+' '+String(error.message||'').slice(0,180));
            emit({ev:'cover_error',id:msg.id,code:error.code||'COVER'});
        });
        default:throw U.error('Неизвестная команда.','BAD_REQUEST');
        }
    }
    async function handle(msg,reply,fromUi){
        const serial=account.serial;
        try{return await command(msg,reply,fromUi);}
        catch(e){
            diagnostic('failure',{command:msg&&msg.cmd},e);
            if(e.code==='CANCELLED')return;
            if(e.code==='AUTH_INVALID'){
                if(closing || serial!==account.serial)return;
                account.logout();await player.stop(true);
            }
            const sendError=msg && msg.cmd==='release_audio' && reply?reply:emit;
            sendError({ev:'error',cmd:msg && msg.cmd,rid:msg && msg.rid,message:e.message,code:e.code||'ERROR'});
        }
    }
    async function start(){
        if(audioChannel)await audioChannel.start();
        U.mkdir(path.dirname(o.socket),0o755);
        return new Promise((resolve,reject)=>{
            U.mkdir(path.dirname(o.socket),0o755);try{fs.unlinkSync(o.socket);}catch(e){if(e.code!=='ENOENT')return reject(e);}
            server=net.createServer(socket=>{
                if(closing){socket.destroy();return;}
                clients.add(socket);socket.setEncoding('utf8');let text='';
                const writer=new SocketWriter(socket,fields=>diagnostic('client',fields));writers.set(socket,writer);
                const reply=value=>writer.send(value);
                socket.on('data',part=>{text+=part;if(text.length>1024*1024){diagnostic('client',{reason:'socket',code:'RESPONSE',bytes:Buffer.byteLength(text)});socket.destroy();return;}let n;while((n=text.indexOf('\n'))>=0){const line=text.slice(0,n);text=text.slice(n+1);try{const message=JSON.parse(line);
                    if(message && message.cmd==='hello'){uiClients.add(socket);diagnostic('client',{connected:true,peerVersion:message.version});clearTimeout(disconnectTimer);coverAnnounced.clear();}
                    handle(message,reply,uiClients.has(socket));}catch(e){socket.destroy();}}});
                socket.on('error',()=>{});socket.on('close',()=>{
                    writer.close();writers.delete(socket);clients.delete(socket);
                    if(!uiClients.delete(socket) || uiClients.size || closing)return;
                    diagnostic('client',{connected:false,reason:'socket'});
                    if(wheelGate)wheelGate.setRenderer(false);
                    disconnectTimer=setTimeout(()=>{if(!uiClients.size)releaseAudio().catch(error=>o.log('release on disconnect: '+String(error.code||'AUDIO')));},1500);
                });
            });
            server.on('error',reject);server.listen(o.socket,()=>{fs.chmodSync(o.socket,0o660);if(process.getuid()===0 && !o.noSetuid)fs.chownSync(o.socket,0,12202);resolve();});
        });
    }
    function close(){
        if(closePromise)return closePromise;
        closing=true;
        clearInterval(diagnosticTimer);diagnostic('shutdown',{reason:'close'});
        closePromise=(async()=>{
            if(player.volumePause)player.volumePause.close();
            o.log('service shutdown: begin');
            // Stop accepting clients before awaiting audio/workers. Otherwise
            // the UI can reconnect during release and keep server.close pending.
            const stopped=server && server.listening?new Promise(resolve=>server.close(resolve)):Promise.resolve();
            clearTimeout(disconnectTimer);clearInterval(warmTimer);if(wheelGate)wheelGate.close();if(warm)await warm.close();account.close();const downloadsClosed=offline.close();bridge.close();imageQueue.close();images.forEach(child=>child.kill('SIGKILL'));
            clients.forEach(socket=>socket.destroy());await Promise.all([downloadsClosed,player.stop(true)]).catch(error=>o.log('service shutdown: '+String(error.message||error).slice(0,160)));
            if(player.audio.closeControls)await player.audio.closeControls();
            o.log('service shutdown: player stopped');
            await stopped;
            if(audioChannel)await audioChannel.close();
            o.log('service shutdown: complete');
            await new Promise(resolve=>{let done=false;const finish=()=>{if(done)return;done=true;clearTimeout(timer);resolve();};
                const timer=setTimeout(finish,250);diagnostics.close().then(finish,finish);});
        })();
        return closePromise;
    }
    return {version:VERSION,handle:handle,start:start,close:close,account:account,player:player,bridge:bridge,offline:offline,warmCache:warm,hello:hello,settings:settings,diagnostics,
        diagnosticExit:code=>diagnostics.terminal('exit',Object.assign(diagnosticState(),{exitCode:code,reason:'process'}))};
}
module.exports={create:create,VERSION:VERSION};
if(require.main===module){
    const app=create({engine:'native'});app.start().catch(error=>{console.error(error.message);process.exitCode=1;});
    process.on('exit',code=>app.diagnosticExit(code));
    ['SIGTERM','SIGINT'].forEach(signal=>process.on(signal,()=>app.close().then(()=>process.exit(0))));
}
