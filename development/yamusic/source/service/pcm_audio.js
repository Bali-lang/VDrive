'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
const cp=require('child_process'),path=require('path'),U=require('./util'),Route=require('./am_route').Route;
const NativePlayback=require('./native_playback').NativePlayback;
const Controls=require('./pcm_controls').Controls,nativeQueue=require('./audio').nativeQueue;
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
class PCMAudio{
    constructor(options,handlers){
        this.o=Object.assign({},options,{nativeSchedule:options.nativeSchedule||nativeQueue()});this.h=handlers||{};this.manager=options.pcmRoute||new Route(this.o);
        this.controlsReady=false;
        this.controls=new Controls(this.o,{owner:()=>this.h.owner && this.h.owner(),command:(command,generation,source)=>{if(this.h.control)this.h.control(command,generation,source);},authority:ready=>{this.controlsReady=ready;if(this.h.controlsChanged)this.h.controlsChanged();}});
        this.streaming=true;this.foreign=false;
        if(this.manager)this.manager.onRequest=id=>this.requestRelease(id);
        if(!this.o.pcmSink || this.o.playbackProbe){
            const sample=async()=>{
                const id=this.manager.connId;
                if(!this.disconnecting && id!=null && this.manager.lost && await this.manager.lost(id) && !this.disconnecting)return {routeGone:true};
                return this.o.playbackProbe?this.o.playbackProbe():this.controls.playbackSample();
            };
            this.probe=new NativePlayback(sample,()=>{
                this.abandonRoute();
                if(this.h.takeover)this.h.takeover();
            },this.o.playbackInterval);
            this.probe.onSample=sample=>this.retryRelease(sample);
        }
        this.jobs=new Map();this.byPath=new Map();this.ownedFiles=new Set();this.serial=0;this.status={state:'idle',epoch:0};this.epoch=0;this.closed=false;
        this.discovery=this.manager.init().catch(error=>{this.o.log('pcm route discovery: '+error.message);});
    }
    // Another application asked for the shared media source. BMW gives it to the
    // requester; we only have to stop writing samples and stop pretending to own it.
    requestRelease(id){
        if(this.foreign || !this.manager || this.manager.connId==null)return;
        this.o.log('audio: another application asked for the channel ('+id+'), releasing');
        this.abandonRoute();
        if(this.h.takeover)this.h.takeover();
    }
    abandonRoute(){
        this.pendingRelease=null;this.foreign=true;
        this.controls.abandon();
        if(this.manager.abandon)this.manager.abandon();
    }
    get connId(){return this.manager.connId;}
    get mediaButtons(){return this.controls.buttons;}
    enableButtons(current){return this.controls.enable(()=>!this.foreign && current(),()=>this.ownsConnection());}
    async closeControls(){await this.cancelRelease();if(this.probe)this.probe.stop();return this.controls.close();}
    async init(){
        if(this.child && this.ready)return;
        if(this.initializing)return this.initializing;
        this.initializing=(async()=>{
            this.failure=null;this.ready=false;this.closed=false;
            const args=['-I',path.join(__dirname,'pcm_engine.py')];
            if(this.o.pcmSink)args.push('--sink',this.o.pcmSink);
            this.child=cp.spawn(this.o.python||'/var/opt/mgu-python/current/bin/python3',args,{stdio:['pipe','pipe','pipe'],cwd:'/',env:{}});
            const child=this.child;let text='',detail='';
            child.stdout.on('data',part=>{
                text+=part;if(text.length>1024*1024){child.kill('SIGKILL');return;}
                let at;while((at=text.indexOf('\n'))>=0){const line=text.slice(0,at);text=text.slice(at+1);try{this.receive(JSON.parse(line));}catch(error){this.o.log('pcm event: '+error.message);}}
            });
            child.stderr.on('data',part=>{if(detail.length<400)detail+=String(part).slice(0,400-detail.length);});
            child.stdin.on('error',()=>{});
            child.on('error',()=>{this.failure=U.error('Не удалось запустить потоковый декодер.','PCM_RUNTIME');});
            child.on('close',code=>{
                if(this.child!==child)return;
                this.child=null;this.ready=false;
                if(!this.closed){this.failure=this.failure||U.error('Потоковый декодер остановлен.','PCM_RUNTIME');if(this.h.failure)this.h.failure(this.failure);}
            });
            await this.wait(()=>true,()=>this.ready,5000);
            await this.manager.init();
        })();
        try{await this.initializing;}finally{this.initializing=null;}
    }
    send(message){if(this.child && !this.child.killed && this.child.stdin.writable)this.child.stdin.write(JSON.stringify(message)+'\n');}
    receive(message){
        const event=message.event||message.ev;message.event=event;
        if(event==='ready'){
            if(!message.live && !this.o.pcmSink){this.failure=U.error('Выход на динамики не подтверждён.','PCM_OUTPUT');return;}
            this.ready=true;
        }
        if(event==='prepared'){
            const job=this.jobs.get(message.token);if(job){job.prepared=true;job.totalMs=message.totalFrames/48;}
        }
        if(['state','time','track'].indexOf(event)>=0 && message.epoch>=this.epoch){
            this.status=Object.assign({},this.status,message);
            const job=this.jobs.get(message.token);
            if(job && (event==='track' || message.state==='playing')){job.used=true;job.started=true;}
        }
        if(event==='error'){
            if(message.rejected || Number.isInteger(message.epoch) && message.epoch<this.epoch)return;
            const error=U.error(message.message||'Не удалось воспроизвести поток.',message.code||'PCM');
            const job=this.jobs.get(message.token);if(job)job.failure=error;
            if(!this.ready || message.code==='ALSA')this.failure=error;
        }
        if(this.h.message)this.h.message(message);
    }
    async wait(current,test,timeout){
        const end=Date.now()+(timeout||30000);
        while(current()){
            if(this.failure)throw this.failure;
            if(test())return true;
            if(Date.now()>end)throw U.error('Потоковый звук не подтвердил готовность.','PCM_TIMEOUT');
            await delay(10);
        }
        return false;
    }
    prepare(record,offset,force){
        if(!this.child || !this.ready)return null;
        offset=offset||0;const key=record.path+':'+offset,old=this.byPath.get(key);
        if(old && !old.failure && !force && !old.used)return old;
        if(this.jobs.size>=6){
            const victim=Array.from(this.jobs.values()).find(job=>job.token!==this.activeToken && job.token!==this.nextToken);
            if(!victim)return null;
            this.jobs.delete(victim.token);
            this.byPath.forEach((job,id)=>{if(job===victim)this.byPath.delete(id);});
            this.send({cmd:'drop',tokens:Array.from(this.jobs.keys())});
        }
        const job={token:'pcm-'+(++this.serial),record:record,offset:offset,prepared:false,used:false};
        this.jobs.set(job.token,job);this.byPath.set(key,job);this.ownedFiles.add(record.path);
        this.send({cmd:'prepare',token:job.token,path:record.path,completePath:record.completePath||'',errorPath:record.errorPath||'',offsetMs:Math.floor(offset)});
        return job;
    }
    async activate(record,offset,epoch,current){
        await this.cancelRelease();
        if(!current())return null;
        const starting=!this.child,before=this.manager.birth;
        if(starting){
            this.foreign=false;
            if(this.probe)await this.probe.before(current);
        }
        if(!current())return null;
        await this.manager.connect(current);
        if(this.probe && starting){
            this.probe.bind(this.manager.birth!==before?this.manager.birth:null);
            if(current() && !this.probe.canRelease(this.probe.previous,this.manager.birth))
                throw U.error('BMW не подтвердил новое соединение медиаканала.','AUDIO_ROUTE_STATE');
        }
        if(!current())return null;
        if(this.probe)this.probe.start();
        await this.init();if(!current())return null;
        this.keep([record.path],true);
        const key=record.path+':'+(offset||0),old=this.byPath.get(key);
        const job=old && !old.used && !old.failure?old:this.prepare(record,offset,false);
        if(!job)throw U.error('Не удалось подготовить потоковый буфер.','PCM_BUFFER');
        await this.wait(current,()=>{if(job.failure)throw job.failure;return job.prepared;});
        if(!current())return null;
        this.epoch=epoch;this.activeToken=job.token;this.file=record.path;this.nextToken=null;
        this.send({cmd:'play',token:job.token,epoch:epoch});
        this.keep([record.path]);
        if(!await this.wait(current,()=>job.started && this.status.token===job.token && this.status.epoch===epoch && this.status.elapsedFrames>offset*48))return null;
        return job;
    }
    keep(paths,activeOnly){
        const desired=new Set(paths),tokens=new Set();
        if(this.activeToken)tokens.add(this.activeToken);
        if(this.nextToken)tokens.add(this.nextToken);
        if(!activeOnly)this.byPath.forEach(job=>{if(desired.has(job.record.path) && !job.used)tokens.add(job.token);});
        else this.byPath.forEach(job=>{if(desired.has(job.record.path) && !job.used)tokens.add(job.token);});
        this.send({cmd:'drop',tokens:Array.from(tokens)});
        this.jobs.forEach((job,token)=>{if(!tokens.has(token))this.jobs.delete(token);});
        this.byPath.forEach((job,key)=>{if(!this.jobs.has(job.token))this.byPath.delete(key);});
        this.ownedFiles=new Set(Array.from(this.jobs.values(),job=>job.record.path));
    }
    successor(job,epoch,end){
        if(epoch!==this.epoch || !this.activeToken)return;
        this.nextToken=job?job.token:null;this.send({cmd:'next',token:this.nextToken,epoch:epoch,end:!!end});
    }
    acknowledge(job,epoch){this.activeToken=job.token;this.file=job.record.path;this.epoch=epoch;this.nextToken=null;this.send({cmd:'epoch',epoch:epoch});}
    async pause(epoch,localOnly){
        this.epoch=epoch;this.send({cmd:'pause',epoch:epoch});
        await this.wait(()=>!this.closed,()=>this.status.epoch===epoch && this.status.state==='paused',3000);
        if(!localOnly && !this.foreign)await this.controls.restore(async()=>await this.manager.owns() && !this.foreign);
    }
    async resume(epoch,current){
        this.epoch=epoch;this.send({cmd:'resume',epoch:epoch});
        await this.wait(current,()=>this.status.epoch===epoch && this.status.state==='playing',30000);
    }
    async ownsConnection(){
        const active=!!this.child && !!this.activeToken && ['playing','buffering','paused'].indexOf(this.status.state)>=0;
        if(!active){const reason=JSON.stringify({child:!!this.child,activeToken:this.activeToken,statusToken:this.status.token,state:this.status.state,epoch:this.epoch,statusEpoch:this.status.epoch});if(reason!==this.ownershipRejection){this.ownershipRejection=reason;this.o.log('media controls: PCM ownership rejected '+reason);}return false;}
        this.ownershipRejection=null;return this.manager.owns();
    }
    async currentTime(){return {elapsed:(this.status.elapsedFrames||0)/48,total:(this.status.totalFrames||0)/48};}
    async currentPath(){return this.file;}
    async currentState(){return this.status.state==='playing'?'PLAYER_STATE_PLAY':this.status.state==='paused'?'PLAYER_STATE_PAUSE':'PLAYER_STATE_STOP';}
    async cancelRelease(){
        this.pendingRelease=null;
        if(this.retrying)await this.retrying;
    }
    retryRelease(sample){
        const ticket=this.pendingRelease;
        if(!ticket || !ticket.retry || ticket.attempts>=3 || this.retrying || Date.now()<ticket.after ||
           this.child || this.manager.connId!==ticket.id || this.manager.birth!==ticket.birth ||
           !this.probe.canRelease(sample,ticket.birth))return;
        ticket.attempts++;ticket.after=Date.now()+1000*ticket.attempts;
        const run=Promise.resolve().then(()=>this.finishRelease(ticket)).catch(()=>{});
        this.retrying=run;run.then(()=>{if(this.retrying===run)this.retrying=null;});
    }
    async finishRelease(ticket){
        const current=()=>this.pendingRelease===ticket && !this.foreign && this.manager.connId===ticket.id && this.manager.birth===ticket.birth;
        if(!current())return;
        if(this.probe && ticket.id!=null){
            const sample=await this.probe.fresh();if(!current())return;
            if(this.probe.observe(sample)){this.abandonRoute();this.probe.stop();return;}
            if(!this.probe.canRelease(sample,ticket.birth))
                throw U.error('BMW не подтвердил освобождение медиаканала.','AUDIO_RELEASING');
        }
        const allowed=()=>current() && (!this.probe || ticket.id==null || this.probe.canRelease(this.probe.previous,ticket.birth));
        try{await this.controls.restore(async()=>await this.manager.owns() && allowed());}
        catch(error){this.o.log('media controls release: '+String(error.code||'CONTROL'));}
        if(!current())return;
        this.disconnecting=true;
        try{await this.manager.release(allowed);}finally{this.disconnecting=false;}
        if(this.pendingRelease!==ticket)return;
        if(this.manager.connId!=null || this.manager.uncertain)
            throw U.error('BMW не подтвердил освобождение медиаканала.','AUDIO_RELEASING');
        this.pendingRelease=null;
        if(this.probe)this.probe.stop();
    }
    async release(){
        await this.cancelRelease();
        this.closed=true;
        const child=this.child;this.child=null;this.ready=false;this.activeToken=this.nextToken=null;
        if(child){
            const stopped=new Promise(resolve=>child.once('close',resolve));
            if(child.stdin.writable)child.stdin.end('{"cmd":"close"}\n');
            const timer=setTimeout(()=>child.kill('SIGKILL'),3000);await stopped;clearTimeout(timer);
        }
        this.jobs.clear();this.byPath.clear();this.ownedFiles.clear();this.status={state:'idle',epoch:this.epoch};
        if(this.foreign){if(this.probe)this.probe.stop();return;}
        const ticket={id:this.manager.connId,birth:this.manager.birth,attempts:0,after:0,retry:false};
        this.pendingRelease=ticket;
        try{await this.finishRelease(ticket);}
        catch(error){
            if(this.pendingRelease===ticket && this.probe && ticket.id!=null){ticket.retry=true;this.probe.start();}
            throw error;
        }
    }
}
module.exports={PCMAudio:PCMAudio};
