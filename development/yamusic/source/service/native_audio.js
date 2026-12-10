'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// Complete local files are decoded and played by BMW, never by our ALSA worker.
const Audio=require('./audio').Audio,Route=require('./am_route').Route,U=require('./util'),tolerance=require('./audio_position').durationTolerance;
const Controls=require('./pcm_controls').Controls; // Shared inputs only, no PCM audio backend.
const VolumeObserver=require('./volume_pause').Observer;
const connected=row=>row && (row.connectionState==='CS_CONNECTED'||row.connectionState===2);
class NativeAudio extends Audio{
    diagnostic(fields){try{if(this.opts.diagnostic)this.opts.diagnostic('stage',fields);}catch(ignore){}}
    constructor(options,handlers){
        super(options,handlers);
        this.manager=new Route(Object.assign({},options,{nativeSchedule:this.schedule,routeLeaseFile:'native-route.json'}));
        this.manager.onRequest=()=>{if(this.connId!==null && this.h.takeover)this.h.takeover('another route requested');};
        this.engine='native';this.monitor=null;this.checking=false;this.revision=0;this.confirmed=false;
        this.controlsReady=false;
        this.volumeObserver=new VolumeObserver(this);this.volumeStarted=false;
        this.manager.onIdleActivity=routes=>{if(this.h.volume)this.h.volume({interrupted:true,routes});};
        this.controls=new Controls(Object.assign({},options,{nativeSchedule:this.schedule,forwardedButtons:()=>this.mediaButtons}),{
            owner:()=>this.h.owner&&this.h.owner(),
            command:(command,generation,source)=>{if(this.h.control)this.h.control(command,generation,source);},
            authority:ready=>{this.controlsReady=ready;if(this.h.controlsChanged)this.h.controlsChanged();}
        });
    }
    async init(){
        if(this.initializing)return this.initializing;
        this.initializing=(async()=>{await super.init();await this.manager.init();
            if(this.opts.mgaAudio){this.opts.mgaAudio.wrap(this.cc);this.opts.mgaAudio.wrap(this.mp);this.opts.mgaAudio.wrap(this.manager.cc);}
            if(!this.volumeStarted){this.volumeStarted=true;this.volumeObserver.start().catch(error=>this.opts.log('volume observer: '+String(error.code||error.message).slice(0,120)));}
            const desc=await this.descriptions();this.nativeSeekAvailable=!!(desc.MediaPlayer.methods&&desc.MediaPlayer.methods.setTime);})();
        try{await this.initializing;}finally{this.initializing=null;}
    }
    // Player calls this for a user Play/resume, never at service startup or on loss.
    async dropLeftovers(current){
        current=current||(()=>true);
        if(this.opts.mgaAudio)return; // The cooperative transaction owns acquisition.
        await this.init();if(!current())return;
        await this.manager.connect(current,{takeover:true});
        this.connId=this.manager.connId;
    }
    async playNow(file,current,media,dispatch){
        current=current||(()=>true);
        this.confirmed=false;this.seekTicket=null;
        await this.init();if(!current())return;
        await this.manager.connect(current,this.opts.mgaAudio?{borrowIdle:(id,valid)=>this.borrowableIdle(id,valid)}:undefined);this.connId=this.manager.connId;
        if(!current() || this.connId===null)return;
        const attempt=await this.beforeFile(file,current);
        const reply=await this.mp.playFile(file,current,()=>{attempt.dispatched=true;if(dispatch)dispatch();});
        this.diagnostic({stage:'playFile',nativeError:reply&&reply.EntError,conn:this.connId});
        if(!reply && !current())return;
        if(!reply || reply.EntError!=='OK')throw U.error('BMW не запустил аудиофайл.','NATIVE_PLAY');
        this.file=file;this.ownedFiles.add(file);this.unconfirmedDurations.set(file,media&&media.durationMs);
        this.expectedDuration=media&&media.durationMs;this.revision++;attempt.revision=this.revision;attempt.accepted=true;
        if(media&&media.nativeSeek&&current())await this.seekNative(media.targetMs,current);
    }
    async replaceFile(file,current,media,dispatch){
        this.confirmed=false;this.seekTicket=null;
        const attempt=await this.beforeFile(file,current);
        const sent=()=>{attempt.dispatched=true;if(dispatch)dispatch();};
        let before;
        // Some firmware clears currentItemPath at EOF while retaining the route.
        // Require a stopped, completed clock of our previous file before advancing.
        if(this.hasPath&&this.pathKnown&&await this.currentPath()===''&&await this.currentState()==='PLAYER_STATE_STOP'){
            const id=this.connId,clock=await this.currentTime(),expected=this.expectedDuration;
            if(!Number.isFinite(expected)||!clock||Math.abs(clock.total-expected)>tolerance({})||clock.elapsed<expected-2000||
               !await this.route(id)||!current())throw U.error('BMW не подтвердил завершение нашего трека.','NATIVE_OWNERSHIP');
            before={path:this.file,clock,state:'PLAYER_STATE_STOP'};
            if(await this.currentPath()!==''||await this.currentState()!=='PLAYER_STATE_STOP'||!current())return;
            const reply=await this.mp.playFile(file,current,sent);
            this.diagnostic({stage:'playFile',nativeError:reply&&reply.EntError,conn:this.connId});
            if(!reply&&!current())return;
            if(!reply||reply.EntError!=='OK')throw U.error('BMW не запустил следующий трек.','NATIVE_PLAY');
            this.file=file;this.ownedFiles.add(file);this.unconfirmedDurations.set(file,media&&media.durationMs);
        }else before=await super.replaceFile(file,current,media,sent);
        if(before){this.expectedDuration=media&&media.durationMs;this.revision++;attempt.revision=this.revision;attempt.accepted=true;
            if(media&&media.nativeSeek&&current())await this.seekNative(media.targetMs,current);}
        return before;
    }
    async borrowableIdle(id,current){
        const rejected=admission=>{if(current())this.diagnostic({stage:'admission',admission,conn:id});return false;};
        if(!this.hasPath)return rejected('path_unavailable');
        if(!Number.isInteger(id))return rejected('route');
        const idle=require('./audio_idle');
        let sample;
        try{
            const ok=await idle.probe(async()=>{
                const [rows,state,paths,value,time]=await Promise.all([this.manager.connections(),this.currentState(),this.currentPath(),
                    this.mp.getValue('currentItemMetadata',800),this.currentTime()]);
                const meta=value&&value.currentItemMetadata!==undefined?value.currentItemMetadata:value;
                sample={rows,state,paths,meta,time};return sample;
            },current,id);
            if(ok||!current())return ok;
        }catch(error){rejected('getter');throw error;}
        // Explain the sample rejected by the shared probe without rereading
        // the decoder, recording paths, or changing the admission predicate.
        if(sample.state!=='PLAYER_STATE_STOP')return rejected('state');
        if(sample.paths===null)return rejected('path_unknown');
        if(sample.paths!=='')return rejected('path_present');
        if(!sample.time||sample.time.elapsed!==0||[0,1].indexOf(sample.time.total)<0)return rejected('clock');
        if(!Array.isArray(sample.meta)||sample.meta.some(r=>r&&r.value&&typeof r.value.stringValue==='string'&&r.value.stringValue.length))return rejected('metadata');
        return rejected(idle.idle(sample,id)?'engine':'route');
    }
    async beforeFile(file,current){
        const attempt={file,id:this.connId,ownership:this.manager.ownership,revision:this.revision,dispatched:false,accepted:false};
        if(this.hasPath){
            try{attempt.previousPath=await this.currentPath();}catch(error){attempt.previousPath=null;}
            if(!current())return attempt;
            const unclaimed=this.manager.borrowedIdle&&!this.file;
            if(attempt.previousPath===null||unclaimed&&attempt.previousPath!==''){
                // No playFile has been dispatched on the borrowed transport.
                // Abandon our local claim if another target appeared meanwhile.
                if(unclaimed)this.forget();
                throw U.error('BMW не подтвердила текущий файл аудиоканала.','NATIVE_OWNERSHIP');
            }
            attempt.pathRead=true;
        }
        if(!current())return attempt;
        this.attempt=attempt;return attempt;
    }
    async canRetryFile(media,current){
        const a=this.attempt;
        if(!current()||!a||!a.dispatched||a.file!==media.path||a.id!==this.connId||a.ownership!==this.manager.ownership||a.revision!==this.revision)return false;
        const rows=await this.manager.connections();if(!current())return false;
        if(!rows.some(row=>this.manager.matches(row,a.id)&&connected(row))||rows.some(row=>row.mainConnectionID!==a.id&&
            row.sourceID===this.manager.source&&row.sinkID===this.manager.sink&&
            (connected(row)||row.connectionState==='CS_CONNECTING'||row.connectionState===1)))return false;
        if(this.hasPath){
            try{const file=await this.currentPath();return current()&&file!==null&&(file===''||file===a.file||a.pathRead&&file===a.previousPath);}
            catch(error){return false;}
        }
        const state=await this.currentState();if(!current())return false;
        if(state==='PLAYER_STATE_STOP')return true;
        if(a.accepted&&this.file===a.file){const clock=await this.currentTime();return current()&&clock&&clock.total>0&&Math.abs(clock.total-media.durationMs)<=tolerance(media);}
        return false;
    }
    async seekNative(ms,current){
        if(!this.nativeSeekAvailable)throw U.error('BMW не поддерживает перемотку этого формата.','NATIVE_SEEK');
        if(!current()||!await this.ownsPlayback()||!current())throw U.error('Аудиоканал уже передан другому приложению.','NATIVE_OWNERSHIP');
        const id=this.connId,file=this.file,revision=this.revision;
        const reply=await this.mp.callWhen('setTime',{newTimeElapsed:Math.max(1,Math.round(ms))},3000,()=>current()&&this.connId===id&&this.revision===revision);
        if(!reply&&!current())return;
        if(!reply||['OK',0].indexOf(reply.EntError)<0)throw U.error('BMW отказал в перемотке FLAC.','NATIVE_SEEK');
        this.seekTicket={id,file,revision,ms};
    }
    nativeSeekMatches(media){
        const ticket=this.seekTicket;return !!(ticket&&ticket.file===media.path&&ticket.id===this.connId&&ticket.revision===this.revision&&ticket.ms===media.targetMs);
    }
    async connection(id){
        if(id===null || id!==this.connId || id!==this.manager.connId)return false;
        const list=await this.manager.connections();
        if(id!==this.connId)return false;
        return list.find(row=>this.manager.matches(row,id))||false;
    }
    async route(id){return connected(await this.connection(id));}
    async foreignFile(){
        if(!this.hasPath)return false;
        const file=await this.currentPath();
        return file===null || (file!=='' && !this.ownedFiles.has(file));
    }
    async ownsPlayback(){
        const id=this.connId;
        return id!==null && await this.route(id) && !await this.foreignFile().catch(()=>true) && id===this.connId;
    }
    async ownsConnection(){
        if(!await this.ownsPlayback())return false;
        if(this.hasPath&&this.pathKnown&&await this.currentPath()!==this.file)return false;
        return await this.currentState()==='PLAYER_STATE_PLAY';
    }
    async volumeBaseline(){return (await this.manager.connections()).filter(row=>row.sinkID===this.manager.sink&&row.sourceID!==this.manager.source);}
    async canVolumeResume(path,current,baseline){
        if(!current()||!this.hasPath||!path||this.connId!==null)return false;
        const rows=await this.manager.connections();if(!current())return false;
        if(rows.some(row=>![4,'CS_DISCONNECTED'].includes(row.connectionState)&&(row.sourceID===this.manager.source||row.sinkID===this.manager.sink&&
            !(baseline||[]).some(old=>old.mainConnectionID===row.mainConnectionID&&old.sourceID===row.sourceID&&old.sinkID===row.sinkID))))return false;
        const file=await this.currentPath();if(!current()||file!==''&&file!==path)return false;
        const state=await this.currentState();return current()&&['PLAYER_STATE_STOP','PLAYER_STATE_PAUSE'].includes(state);
    }
    forget(){
        this.stopMonitor();this.revision++;this.confirmed=false;this.attempt=null;this.seekTicket=null;
        if(this.mediaButtons)this.mediaButtons.abandon();
        this.manager.abandon();this.connId=null;this.file=null;this.pathKnown=false;
        this.ownedFiles.clear();this.unconfirmedDurations.clear();
    }
    async checkOwnership(){
        if(this.checking || this.releasing || !this.confirmed || this.connId===null || !this.file)return;
        this.checking=true;const id=this.connId,revision=this.revision;
        try{
            const list=await this.manager.connections(),row=list.find(row=>this.manager.matches(row,id));
            // BMW can suspend this established connection on knob pause and reconnect it on resume.
            // Keep monitoring the file and competing requests throughout that transition.
            const transitioning=row && [1,5,'CS_CONNECTING','CS_SUSPENDED'].includes(row.connectionState);
            let reason=!connected(row)&&!transitioning?'audio route lost':await this.foreignFile()?'native file changed':'';
            if(!reason&&!this.pathKnown&&Number.isFinite(this.expectedDuration)&&await this.currentState()==='PLAYER_STATE_PLAY'){
                const clock=await this.currentTime();
                if(clock&&clock.total>0&&Math.abs(clock.total-this.expectedDuration)>tolerance({}))reason='native file duration changed';
            }
            if(id!==this.connId || revision!==this.revision || this.releasing)return;
            if(reason){
                this.forget();
                if(this.h.takeover)this.h.takeover(reason);
            }else this.manager.inspect(list);
        }catch(error){this.opts.log('native ownership read: '+String(error.code||error.message).slice(0,120));}
        finally{this.checking=false;}
    }
    async enableButtons(current){
        if(current())this.confirmed=true;
        if(current() && this.connId!==null && !this.monitor){
            this.monitor=setInterval(()=>this.checkOwnership(),this.opts.nativePollMs||250);
            if(this.monitor.unref)this.monitor.unref();
        }
        this.buttonSetup=this.controls.enable(current,()=>this.ownsConnection());
        await this.buttonSetup;
    }
    stopMonitor(){clearInterval(this.monitor);this.monitor=null;}
    async release(){
        if(this.pending)await this.pending;
        if(this.buttonSetup)await this.buttonSetup.catch(()=>{});
        if(this.releasing)return this.releasing;
        this.stopMonitor();this.confirmed=false;this.attempt=null;this.seekTicket=null;
        const id=this.connId;if(id===null)return;
        // A cancelled start has not acquired file ownership merely by borrowing
        // an idle BMW transport. Keep it intact for the next explicit Play.
        if(this.manager.borrowedIdle&&!this.file){
            this.forget();return;
        }
        const revision=this.revision;
        const release=(async()=>{
            const ours=async()=>{
                if(this.connId!==id || this.revision!==revision)return false;
                const row=await this.connection(id);
                if(!row || await this.foreignFile().catch(()=>true))return false;
                return this.connId===id && this.revision===revision;
            };
            if(!await ours()){this.forget();return;}
            if(this.file && await this.route(id)){
                await this.button('STOP');
            }
            if(!await ours()){this.forget();return;}
            if(this.mediaButtons)await this.mediaButtons.restore(ours);
            if(!await ours()){this.forget();return;}
            await this.manager.release(()=>this.connId===id&&this.revision===revision,async()=>{
                if(await ours())return true;
                this.forget();return false;
            });
            if(this.manager.connId!==null)throw U.error('BMW не подтвердил освобождение медиаканала.','AUDIO_RELEASING');
            if(this.connId===id){this.connId=null;this.file=null;this.pathKnown=false;this.revision++;this.ownedFiles.clear();this.unconfirmedDurations.clear();}
        })();
        this.releasing=release;
        try{await release;}finally{if(this.releasing===release)this.releasing=null;}
    }
    async closeControls(){this.volumeObserver.close();this.stopMonitor();this.manager.watching=false;await this.controls.close();}
}
module.exports={NativeAudio};
