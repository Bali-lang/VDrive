'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
const fs=require('fs'),path=require('path'),Base=require('./player').Player,U=require('./util'),PCMAudio=require('./pcm_audio').PCMAudio;
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
class StreamPlayer extends Base{
    constructor(options){
        super(options);
        this.audio=options.pcmAudio||new PCMAudio(Object.assign({},options.audioOptions,options.pcmOptions||{}),{
            message:event=>this.engineMessage(event),failure:error=>this.engineFailure(error),
            takeover:()=>{this.o.log('native media playback or route change: pausing music');this.releaseForHandoff().catch(error=>this.o.log(error.message));},
            owner:()=>this.item() && this.acceptsControls() && this.item().id+':'+this.gen,
            control:(command,generation,source)=>{this.wheel(command,generation,source).catch(error=>this.o.log('media controls: '+error.message));},
            controlsChanged:()=>this.emit()});
        this.buffering=false;this.armed=null;this.backgroundPreparation=null;this.failedSources=new Map();
    }
    snapshot(){return Object.assign(super.snapshot(),{engine:'pcm',buffering:this.buffering,controlsReady:this.acceptsControls(),serviceControls:!!this.audio.controlsReady});}
    armControls(){const gen=this.gen;if(this.audio.enableButtons)Promise.resolve().then(()=>this.audio.enableButtons(()=>this.current(gen) && this.state==='playing')).catch(error=>this.o.log('media buttons: '+error.message));}
    async file(id,quality,timing){
        quality=quality||this.o.quality();const key=this.fileKey(id,quality),scope=this.scope();
        const existing=this.files.get(key);
        if(existing && existing.scope===scope && !existing.failed && fs.existsSync(existing.path)){
            if(this.state==='playing' && this.audio.ready)this.audio.prepare(existing,0);
            if(timing)timing.file=existing.complete?'ready':'streaming';return existing;
        }
        for(const job of this.downloads.values())if(job.key===key && job.scope===scope && !job.cancelled){if(timing)timing.file='pending';return job.ready;}
        if(timing)timing.file='stream';
        const serial=++this.downloadSerial,dir=path.join(this.o.cacheDir,key+'-'+serial),file=path.join(dir,'audio.mp3');
        this.failedSources.delete(key);
        fs.mkdirSync(dir,0o711);this.directories.add(dir);
        const uid=this.o.uid();if(process.getuid()===0 && uid!==0)fs.chownSync(dir,uid,uid);
        let readyResolve,readyReject;
        const job={id:id,key:key,scope:scope,dir:dir,owner:'player-file-'+serial,cancelled:false,
            ready:new Promise((resolve,reject)=>{readyResolve=resolve;readyReject=reject;})};
        const record={path:file,id:id,key:key,quality:quality,scope:scope,source:null,durationMs:(this.items.find(i=>i.id===id)||{}).durationMs||0,
            complete:false,completePath:file+'.done',errorPath:file+'.error',statusPath:file+'.json'};
        const publish=()=>{
            if(job.cancelled || this.scope()!==scope)throw U.error('Загрузка отменена.','CANCELLED');
            this.files.set(key,record);readyResolve(record);
        };
        job.record=record;
        job.promise=(async()=>{
            try{
                if(this.o.warmCache){
                    const local=await this.o.warmCache.materialize(id,quality,file,this.offlineMode());
                    if(local){Object.assign(record,{source:local.source,durationMs:local.durationMs,bytes:local.bytes,complete:true,completePath:'',errorPath:''});if(timing)timing.file='persistent';publish();return record;}
                }
                if(this.o.offline){
                    const local=await this.o.offline.materialize(id,quality,file);
                    const useLocal=local&&(quality!=='lossless'||this.offlineMode()||local.source&&
                        (local.source.codec==='flac'||local.source.losslessRequested===true));
                    if(useLocal){Object.assign(record,{source:local.source,durationMs:local.durationMs,complete:true,completePath:'',errorPath:''});publish();return record;}
                    if(local)U.remove(file);
                    if(this.offlineMode())throw U.error('Трек не скачан для офлайн-прослушивания.','OFFLINE');
                    if(this.o.offline.active)this.o.offline.cancelJob();
                }
                if(job.cancelled)throw U.error('Загрузка отменена.','CANCELLED');
                if(this.o.warmCache)await this.o.warmCache.spaceFor((quality==='lossless'?80:24)*1048576);
                if(job.cancelled || this.scope()!==scope)throw U.error('Загрузка отменена.','CANCELLED');
                let settled=false,failure;
                const writing=this.o.call('stream',{id:id,path:file,quality:quality},job.owner).then(async result=>{
                    Object.assign(record,{source:result.source,durationMs:result.durationMs||record.durationMs,bytes:result.bytes,complete:true});
                    if(this.o.warmCache && !job.cancelled && !record.failed && this.scope()===scope){
                        try{await this.o.warmCache.remember(id,quality,file,result,this.items.find(item=>item.id===id) || timing && timing.item);}catch(e){this.o.log('persistent cache: '+String(e.code||e.message).slice(0,120));}
                    }
                    if(this.media && this.media.path===file && !record.failed){this.source=record.source;this.emit();}
                    settled=true;return result;
                },error=>{settled=true;failure=error;throw error;});
                writing.catch(()=>{});
                while(!settled && !job.cancelled){
                    const status=U.read(record.statusPath,null);
                    if(status && status.bytes>0){record.status=status;record.source=status.source;record.durationMs=status.durationMs||record.durationMs;publish();break;}
                    await delay(5);
                }
                await writing;
                if(failure)throw failure;
                publish();return record;
            }catch(error){
                if(!job.cancelled && this.scope()===scope)this.failedSources.set(key,error);
                record.failed=error;try{U.write(record.errorPath,{code:error.code||'NETWORK'},0o644);}catch(ignored){/* canceled before directory exists */}
                readyReject(error);if(this.files.get(key)===record)this.files.delete(key);throw error;
            }finally{this.downloads.delete(job.owner);}
        })();
        this.downloads.set(job.owner,job);job.promise.catch(()=>{});
        const ready=await job.ready;
        if(this.state==='playing' && this.audio.ready){this.audio.prepare(ready,0);this.armNext();}
        return ready;
    }
    eligible(item,offline){
        if(!super.eligible(item,offline))return false;
        if(!(offline===undefined?this.offlineMode():offline))return true;
        if(this.o.offline && this.o.offline.has(item.id))return true;
        if(this.o.warmCache && this.o.warmCache.hasAny(item.id))return true;
        return Array.from(this.files.values()).some(record=>record.id===item.id && record.scope===this.scope() && record.complete && !record.failed);
    }
    cancelDownloads(keep){
        super.cancelDownloads(keep);
        this.downloads.forEach(job=>{if(job.cancelled && job.record)try{U.write(job.record.errorPath,{code:'CANCELLED'},0o644);}catch(error){/* worker has not opened it yet */}});
    }
    async open(media,gen,retain,takeSource,timing){
        const record=Array.from(this.files.values()).find(row=>row.path===media.path);
        if(!record)throw U.error('Поток отсутствует.','MEDIA');
        this.opening=true;this.openingFile=media.path;this.armed=null;
        try{
            const job=await this.audio.activate(record,media.targetMs||0,gen,()=>this.current(gen));
            if(!job || !this.current(gen))return;
            const value=await this.audio.currentTime();
            media.durationMs=media.totalMs=value.total||media.totalMs;
            this.media=media;this.activePCM=job.token;this.nativeClock={elapsed:value.elapsed,at:Date.now()};this.elapsed=value.elapsed;this.total=media.totalMs;
            this.state='playing';this.buffering=this.audio.status.state==='buffering';this.playingSince=this.buffering?null:Date.now();this.sawPlay=true;this.emit();
            this.o.log('pcm start gen='+gen+' file='+timing.file+' bufferedStartMs='+Math.round(this.elapsed)+' complete='+record.complete);
            this.armNext();
        }finally{this.opening=false;this.openingFile=null;}
    }
    async load(ms,takeSource,retain,requestedAt){
        // PCM seeking addresses decoded samples, so no native MP3 fragment or player reopen.
        if(ms>0 && this.item())return this.seek(ms,takeSource);
        this.armed=null;this.pendingSeek=null;
        return super.load(0,takeSource,retain,requestedAt);
    }
    async seek(ms,takeSource){
        if(!this.item())return;
        const at=Math.max(0,Math.min(Math.floor(Number(ms)||0),Math.max(0,this.total-1000))),paused=this.state==='paused';
        if(paused){
            this.invalidate(this.wanted);this.armed=null;this.pendingSeek=at;this.elapsed=at;this.nativeClock=null;this.emit();return;
        }
        this.updateWindow();const gen=this.invalidate(this.wanted);this.armed=null;this.state='loading';this.elapsed=at;this.emit();
        return this.enqueue(async()=>{
            try{
                const record=await this.file(this.item().id,this.trackQuality||this.o.quality());if(!this.current(gen))return;
                if(takeSource){await this.o.handoff(()=>this.current(gen));if(!this.current(gen))return;}
                const media={path:record.path,targetMs:at,offsetMs:0,durationMs:record.durationMs,totalMs:record.durationMs,frameMs:1000/48};
                await this.open(media,gen,true,false,{file:'sample-seek'});if(!this.current(gen))return;
                this.prefetch(gen);
            }catch(error){if(this.current(gen))this.engineFailure(error);}
        });
    }
    async pause(){
        if(this.state!=='playing' && this.state!=='loading')return;
        this.updateWindow();const gen=this.invalidate(this.wanted);this.armed=null;this.state='paused';this.buffering=false;this.emit();
        if(this.audio.activeToken){await this.audio.pause(gen);if(this.current(gen)){const clock=await this.audio.currentTime();this.elapsed=clock.elapsed;this.emit();}}
    }
    releaseForHandoff(){

        // Invalidate even during the first wave lookup, before there is an item.
        const token=this.activePCM,epoch=this.gen,gen=this.invalidate(this.wanted);
        const hadTrack=!!this.item();
        clearTimeout(this.streamWarmTimer);
        this.armed=null;this.buffering=false;this.nativeClock=null;
        if(hadTrack){this.state='paused';this.error='';}
        else this.state='idle';
        this.emit();
        const release=this.enqueue(async()=>{
            if(token && this.audio.activeToken===token && this.audio.status.epoch===epoch && this.current(gen)){
                try{
                    await this.audio.pause(gen,true);
                    const clock=await this.audio.currentTime();
                    if(this.current(gen) && this.pendingSeek==null)this.elapsed=clock.elapsed;
                }catch(error){this.o.log('PCM pause before release: '+String(error.code||'PCM'));}
            }
            await this.audio.release();
            if(this.audio.connId!=null || this.audio.manager && this.audio.manager.uncertain)throw U.error('BMW не подтвердил освобождение медиаканала.','AUDIO_RELEASING');
            this.activePCM=null;this.media=null;
            if(this.current(gen))this.emit();
        });
        this.releasingAudio=release;
        const finished=()=>{if(this.releasingAudio===release)this.releasingAudio=null;};
        release.then(finished,finished);
        return release;
    }
    async resume(){
        if(this.state!=='paused')return super.resume();
        if(this.pendingSeek!=null || this.releasingAudio || !this.audio.activeToken){
            const at=this.pendingSeek==null?this.elapsed:this.pendingSeek;this.pendingSeek=null;this.state='loading';
            return this.load(at,!!this.releasingAudio || !this.audio.activeToken,false);
        }
        const gen=this.invalidate(this.wanted);this.state='loading';this.emit();
        try{
            await this.audio.resume(gen,()=>this.current(gen));if(!this.current(gen))return;
            const clock=await this.audio.currentTime();this.state='playing';this.elapsed=clock.elapsed;this.nativeClock={elapsed:this.elapsed,at:Date.now()};this.playingSince=Date.now();this.emit();this.armControls();this.prefetch(gen);this.armNext();
        }catch(error){if(this.current(gen))this.engineFailure(error);}
    }
    async prefetch(gen){
        if(!this.current(gen) || this.state!=='playing')return;
        const record=this.files.get(this.fileKey(this.item().id,this.trackQuality||this.o.quality()));
        if(record && !record.complete){
            const status=U.read(record.statusPath,record.status||{});record.status=status;
            if((status.availableMs||0)-this.elapsed<50000){
                clearTimeout(this.streamWarmTimer);this.streamWarmTimer=setTimeout(()=>this.prefetch(gen),100);return;
            }
        }
        this.backgroundPreparation=super.prefetch(gen);
        await this.backgroundPreparation;if(this.current(gen))this.armNext();
    }
    prepareChanged(){
        if(this.offlineMode() && this.downloads.size){
            const record=this.item() && this.files.get(this.fileKey(this.item().id,this.trackQuality||this.o.quality()));
            this.cancelDownloads(new Set());
            if(record && !record.complete){this.stop(false).catch(error=>this.o.log('offline playback: '+error.message));return;}
        }
        this.armed=null;super.prepareChanged();this.armNext();
    }
    armNext(){
        if(!this.audio.activeToken || this.state!=='playing' || this.opening)return;
        const index=this.nextIndex(false),item=this.items[index];
        if(!item){this.audio.successor(null,this.gen,!this.canExtend());return;}
        const record=this.files.get(this.fileKey(item.id,this.o.quality()));
        if(!record || record.failed){this.audio.successor(null,this.gen,false);return;}
        let job=this.armed && this.armed.item===item && this.armed.record===record?this.audio.jobs.get(this.armed.token):null;
        if(!job){
            job=this.audio.prepare(record,0,index===this.index);
            if(!job)return;
            this.armed={token:job.token,item:item,record:record,generation:this.gen};
        }
        this.audio.successor(job,this.gen,false);
    }
    engineMessage(event){
        if(event.event==='prepared'){if(this.state==='playing')this.armNext();return;}
        if(event.epoch!==this.gen)return;
        if(event.event==='track' && event.automatic){
            const armed=this.armed;
            if(!armed || armed.token!==event.token || armed.generation!==this.gen || this.state!=='playing')return;
            const index=this.items.indexOf(armed.item),job=this.audio.jobs.get(armed.token);if(index<0 || !job)return;
            this.feedback('trackFinished');this.select(index,false);this.trackQuality=armed.record.quality||this.trackQuality;this.source=armed.record.source;this.updateWindow();this.invalidate(this.wanted);
            this.audio.acknowledge(job,this.gen);this.activePCM=job.token;this.armed=null;
            const total=event.totalFrames/48||armed.record.durationMs;
            this.media={path:armed.record.path,targetMs:0,offsetMs:0,durationMs:total,totalMs:total,frameMs:1000/48};
            this.elapsed=event.elapsedFrames/48;this.total=total;this.nativeClock={elapsed:this.elapsed,at:Date.now()};this.playingSince=Date.now();
            this.feedback('trackStarted');this.state='playing';this.buffering=false;this.queue();this.emit();this.armControls();this.prefetch(this.gen);this.armNext();return;
        }
        if(event.token!==this.audio.activeToken || this.opening)return;
        if(event.event==='state'){
            if(event.state==='ended'){this.feedback('trackFinished');this.stop(false).catch(()=>{});return;}
            if(event.state==='buffering' && event.totalFrames && event.elapsedFrames>=event.totalFrames){
                const next=this.items[this.nextIndex(false)],failure=next && this.failedSources.get(this.fileKey(next.id,this.o.quality()));
                if(failure){this.engineFailure(failure);return;}
                if(this.armed){const job=this.audio.jobs.get(this.armed.token);if(job && job.failure){this.engineFailure(job.failure);return;}}
            }
            const buffering=event.state==='buffering';if(buffering!==this.buffering){if(buffering)this.freezeListening();else if(this.state==='playing')this.playingSince=Date.now();this.buffering=buffering;this.emit();}
        }
        if(event.event==='time' && this.state==='playing' && !this.buffering)this.onTime({elapsed:event.elapsedFrames/48,total:event.totalFrames/48||this.total});
        if(event.event==='error' && !event.rejected)this.engineFailure(U.error(event.message,event.code));
    }
    engineFailure(error){
        if(this.state==='idle' || this.audio.foreign || this.state==='paused' && this.releasingAudio)return;
        if(error.code==='DECODE' && this.item()){
            const quality=this.trackQuality||this.o.quality(),record=this.files.get(this.fileKey(this.item().id,quality));
            if(record)record.failed=error;
            if(this.o.warmCache)this.o.warmCache.discard(this.item().id,quality);
        }
        this.invalidate();this.state='error';this.error=error.message;this.buffering=false;this.emit();this.enqueue(()=>this.audio.release()).catch(()=>{});
    }
    trim(){
        if(this.audio.keep){const paths=Array.from(this.files.values()).filter(row=>this.wanted.has(row.key)).map(row=>row.path);this.audio.keep(paths);}
        super.trim();
    }
    stop(clear){clearTimeout(this.streamWarmTimer);this.armed=null;this.pendingSeek=null;this.buffering=false;this.failedSources.clear();return super.stop(clear);}
}
module.exports={StreamPlayer:StreamPlayer};
