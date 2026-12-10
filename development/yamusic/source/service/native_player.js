'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
const fs=require('fs'),path=require('path'),U=require('./util'),Player=require('./player').Player,NativeAudio=require('./native_audio').NativeAudio;
const VolumePause=require('./volume_pause').VolumePause;
class NativePlayer extends Player{
    constructor(options){super(Object.assign({},options,{audioType:NativeAudio}));this.buffering=false;this.volumePause=new VolumePause(this);}
    volume(value){if(!value.interrupted)this.o.emit(Object.assign({ev:'volume'},value));if(this.volumePause)this.volumePause.update(value);}
    emit(){super.emit();if(this.volumePause)this.volumePause.check();}
    snapshot(){
        // Only a live raw provider replaces the GUI's raw-button fallback.
        // A forwarding setter/readback does not prove that events arrive.
        return Object.assign(super.snapshot(),{engine:'native',buffering:false,controlsReady:this.acceptsControls(),serviceControls:!!this.audio.controlsReady});
    }
    eligible(item,offline){
        if(!this.valid(item))return false;
        if(!(offline===undefined?this.offlineMode():offline))return true;
        if(this.o.warmCache&&this.o.warmCache.hasAny(item.id))return true;
        return super.eligible(item,offline);
    }
    async file(id,quality,timing){
        quality=quality||this.o.quality();
        if(['nq','lossless'].indexOf(quality)<0)throw U.error('Неизвестное качество.','BAD_REQUEST');
        const warm=this.o.warmCache,key=this.fileKey(id,quality),scope=this.scope(),cached=this.files.get(key);
        const supported=record=>record&&(!record.source||!record.source.codec||['mp3','flac'].indexOf(record.source.codec)>=0);
        const suitable=record=>supported(record)&&(this.offlineMode()||quality!=='lossless'||record.source&&
            (record.source.codec==='flac'||record.source.losslessRequested===true));
        if(cached){try{if(cached.scope===scope&&suitable(cached)&&fs.lstatSync(cached.path).isFile()){if(timing)timing.file='ready';return cached;}}catch(error){}this.files.delete(key);}
        for(const job of this.downloads.values())if(job.key===key&&job.scope===scope&&!job.cancelled){if(timing)timing.file='pending';return job.promise;}
        const serial=++this.downloadSerial,dir=path.join(this.o.cacheDir,key+'-'+serial),file=path.join(dir,'download.audio');
        fs.mkdirSync(dir,0o711);this.directories.add(dir);
        const uid=this.o.uid();if(process.getuid()===0&&uid!==0)fs.chownSync(dir,uid,uid);
        const job={id,key,scope,dir,owner:'player-file-'+serial,cancelled:false};
        const current=()=>{if(job.cancelled||scope!==this.scope())throw U.error('Загрузка отменена.','CANCELLED');};
        job.promise=(async()=>{
            let result;
            if(warm){
                result=await warm.materialize(id,quality,file,this.offlineMode());current();
                if(result&&!suitable(result)){U.remove(file);result=null;}
                if(result&&timing)timing.file='persistent';
            }
            const library=this.o.offline;
            if(!result&&library){
                job.libraryWaiting=true;
                try{await library.beforePlayback(id,quality);}finally{job.libraryWaiting=false;}
                current();result=await library.materialize(id,quality,file);current();
                if(result&&!suitable(result)){U.remove(file);result=null;}
                if(result&&timing)timing.file='offline';
            }
            if(!result){
                if(this.offlineMode())throw U.error('Этот трек не скачан.','OFFLINE');
                if(timing)timing.file='download';current();
                if(warm)await warm.spaceFor((quality==='lossless'?80:24)*1048576);current();
                result=await this.o.call('download',{id,path:file,quality},job.owner);current();
            }
            if(!supported(result))throw U.error('Яндекс не выдал совместимый FLAC/MP3.','NATIVE_FORMAT');
            const codec=result.source&&result.source.codec==='flac'?'flac':'mp3';
            const st=fs.lstatSync(file);
            if(!st.isFile()||st.size<=0||st.size>(codec==='flac'?256:64)*1048576)throw U.error('Не удалось подготовить аудиотрек.','MEDIA');
            const ready=path.join(dir,'audio.'+codec);fs.renameSync(file,ready);
            const record={id,key,scope,path:ready,source:result.source||null,durationMs:Number(result.durationMs)||0,bytes:st.size,complete:true};
            if(warm&&!result.cached){
                try{await warm.remember(id,quality,record.path,record,this.items.find(item=>item.id===id)||timing&&timing.item);}
                catch(error){this.o.log('native persistent cache: '+String(error.code||error.message).slice(0,120));}
                current();
            }
            this.files.set(key,record);return record;
        })();
        this.downloads.set(job.owner,job);
        try{return await job.promise;}
        catch(error){U.remove(dir);this.directories.delete(dir);throw error;}
        finally{this.downloads.delete(job.owner);}
    }
    async prepareMedia(file,ms,gen,changed){
        if(!file.source||file.source.codec!=='flac')return null;
        const duration=file.durationMs||(this.item()&&this.item().durationMs)||0;
        return {path:file.path,nativeFormat:'flac',sourceCodec:'flac',nativeSeek:ms>0,
            targetMs:ms,offsetMs:0,durationMs:duration,totalMs:duration,
            frameMs:1000/file.source.sampleRate,prerollMs:0};
    }
    async prepareWav(file,ms,gen,changed){
        const target=path.join(path.dirname(file.path),'native-'+gen+'.wav');
        const writing=this.o.call('flac_prepare',{source:file.path,path:target,ms},'player');
        this.segments.set(target,writing);this.fragments.add(target);
        const closed=error=>{
            this.segments.delete(target);
            if(error||!this.current(gen)){
                U.remove(target);U.remove(target+'.part');this.fragments.delete(target);
            }
        };
        const result=await Promise.race([writing.then(value=>{closed(false);return value;},error=>{closed(true);throw error;}),changed]);
        if(!this.current(gen))return null;
        if(!result||result.nativeFormat!=='wav'||result.sampleRate!==file.source.sampleRate||
           result.bitsPerSample!==file.source.bitsPerSample||result.channels!==file.source.channels)
            throw U.error('Не подтверждено сохранение параметров lossless.','NATIVE_LOSSLESS');
        return Object.assign({},result,{path:target});
    }
    async open(media,gen,retain,takeSource,timing){
        const channel=this.o.mgaAudio;
        if(!channel)return this.openNative(media,gen,retain,takeSource,timing);
        return channel.open({file:media.path,current:()=>this.current(gen),connect:!retain,
            confirm:current=>channel.confirmAudio(current)},()=>this.openNative(media,gen,retain,takeSource,timing));
    }
    async openNative(media,gen,retain,takeSource,timing){
        try{return await super.open(media,gen,retain,takeSource,timing);}
        catch(error){
            if(media.nativeFormat!=='flac'||!this.current(gen))throw error;
            const file=Array.from(this.files.values()).find(row=>row.path===media.path);
            const current=()=>this.current(gen);
            if(!file||!this.audio.canRetryFile||!await this.audio.canRetryFile(media,current)){
                if(this.audio.ownsPlayback&&!await this.audio.ownsPlayback())this.onTakeover('native file changed during FLAC start');
                throw error;
            }
            this.o.log('native FLAC not confirmed; preparing lossless WAV fallback: '+String(error.code||'NATIVE_PLAY'));
            this.diagnostic('fallback',{stage:'prepare',gen,codec:'wav'},error);
            const wav=await this.prepareWav(file,media.targetMs||0,gen,this.changed.promise);
            if(!current())return;
            if(!await this.audio.canRetryFile(media,current)){this.onTakeover('ownership changed during WAV preparation');return;}
            // This is the same explicit play/retained session. Do not sweep or
            // reconnect a route that a new application took while conversion ran.
            return super.open(wav,gen,false,false,timing);
        }
    }
    releaseForHandoff(){
        const gen=this.invalidate();this.state=this.item()?'paused':'idle';this.buffering=false;this.error='';this.nativeClock=null;this.emit();
        const draining=this.drainWorkers();
        return this.enqueue(async()=>{await this.audio.release();await draining;if(this.current(gen)){this.media=null;this.trim();}});
    }
    onTakeover(reason){
        this.diagnostic('lost',{reason:'owner'});
        if(this.o.mgaAudio){this.o.mgaAudio.lost(reason);return;}
        if(this.volumePause)this.volumePause.cancel();
        if(this.yielding || !this.item() || ['playing','loading'].indexOf(this.state)<0)return;
        this.o.log('native audio: '+reason+'; keeping position, no automatic reacquire');
        const work=this.releaseForHandoff();this.yielding=work;
        work.catch(error=>this.o.log('native handoff: '+String(error.code||error.message))).then(()=>{if(this.yielding===work)this.yielding=null;});
    }
    async onState(value){
        if(value==='PLAYER_STATE_PLAY')this.sawPlay=true;
        if(this.opening || this.state!=='playing' || value!=='PLAYER_STATE_STOP' || !this.sawPlay)return;
        const gen=this.gen;
        try{
            if(this.audio.currentState && await this.audio.currentState()!=='PLAYER_STATE_STOP')return;
            if(this.audio.ownsPlayback && !await this.audio.ownsPlayback()){
                if(this.current(gen))this.onTakeover('player stopped after ownership changed');return;
            }
        }catch(error){return;}
        if(!this.current(gen)||this.opening||this.state!=='playing')return;
        this.sawPlay=false;
        if(this.total>0 && this.total-this.elapsed<=2000)this.next(false).catch(()=>{});
        else this.onTakeover('player stopped mid-track');
    }
    async onError(value){
        if(value==='NO_ERROR'||value==='ITEM_CHANGE_DELAYED'||this.opening||this.state!=='playing')return;
        const gen=this.gen;
        try{
            if(this.audio.ownsPlayback&&!await this.audio.ownsPlayback()){
                if(this.current(gen))this.onTakeover('error belongs to another player');return;
            }
        }catch(error){return;}
        if(this.current(gen)){this.diagnostic('failure',{stage:'native_error',nativeError:value});super.onError(value);}
    }
}
module.exports={NativePlayer};
