'use strict';
const fs=require('fs'),path=require('path'),U=require('./util');
const NativeAudio=require('./audio').Audio,confirmStart=require('./audio_position').confirmStart;
const LOOKAHEAD=3;
function cancellation(){
    let cancel;
    const promise=new Promise(resolve=>{cancel=resolve;});
    return {promise,cancel};
}
function nowMs(){const t=process.hrtime();return Math.round(t[0]*1000+t[1]/1e6);}
class Player {
    constructor(o){
        this.o=o;this.items=[];this.index=-1;this.state='idle';this.elapsed=0;this.total=0;
        this.gen=0;this.chain=Promise.resolve();this.opening=false;this.sawPlay=false;this.downloadSerial=0;this.queueRevision=0;
        this.changed=cancellation();this.warming=null;this.wanted=new Set();this.neighbors=[];this.artwork=new Set();
        this.shufflePlan=[];this.history=[];this.directories=new Set();this.segments=new Map();this.fragments=new Set();
        this.continuation=null;this.queueReads=new Set();
        this.waveTracks=new WeakMap();
        this.shuffle=false;this.repeat='off';this.radio=null;this.files=new Map();this.downloads=new Map();this.media=null;this.source=null;this.trackQuality=null;this.listenedMs=0;this.playingSince=null;
        const AudioType=o.audioType||NativeAudio;
        this.audio=o.audio || new AudioType(o.audioOptions,{time:v=>this.onTime(v),state:v=>this.onState(v),error:v=>this.onError(v),takeover:reason=>{if(this.onTakeover)this.onTakeover(reason);},
            volume:value=>{if(this.volume)this.volume(value);},
            owner:()=>this.item()&&this.acceptsControls()&&this.item().id+':'+this.gen,
            controlsChanged:()=>this.emit(),
            control:(command,generation,source)=>{this.wheel(command,generation===undefined?this.gen:generation,source||'native').catch(error=>this.o.log('media controls: '+error.message));}});
    }
    item(){return this.items[this.index]||null;}
    diagnostic(event,fields,error){try{if(event==='stage'&&fields&&fields.gen===this.gen)this.diagnosticStage={gen:this.gen,stage:fields.stage};
        if(this.o.diagnostic)this.o.diagnostic(event,Object.assign({gen:this.gen,index:this.index,count:this.items.length,elapsed:this.elapsed,total:this.total,state:this.state},fields),error);}catch(ignore){}}
    snapshot(){return {ev:'player',generation:this.gen,queueRevision:this.queueRevision,state:this.state,item:this.item(),elapsed:this.state==='loading'||this.state==='error'?0:this.elapsed,targetMs:this.elapsed,total:this.total,index:this.index,count:this.items.length,shuffle:this.shuffle,repeat:this.repeat,error:this.error||'',source:this.source,context:this.context?{section:this.context.section,title:this.context.title||''}:null,radio:!!this.radio,positionConfirmed:this.state==='playing' && !!this.nativeClock};}
    emit(){this.o.emit(this.snapshot());}
    queue(){this.o.emit({ev:'queue',items:this.items,index:this.index,revision:this.queueRevision});}
    enqueue(task){const job=this.chain.catch(()=>{}).then(task);this.chain=job.catch(()=>{});return job;}
    current(gen){return gen===this.gen;}
    freezeListening(){if(this.playingSince!==null)this.listenedMs+=Math.max(0,Date.now()-this.playingSince);this.playingSince=null;}
    scope(){return this.o.scope?this.o.scope():'';}
    fileKey(id,quality){return id+'-'+(quality||this.o.quality());}
    cancelDownloads(keep){
        this.downloads.forEach(job=>{
            if(keep && keep.has(job.key) && job.scope===this.scope() && !job.cancelled)return;
            if(job.cancelled)return;
            job.cancelled=true;
            const library=this.o.offline,active=library && library.active;
            if(job.libraryWaiting && active && active.promoted && active.item && String(active.item.id)===job.id)library.cancelJob();
            this.o.cancel(job.owner);
        });
    }
    abandonWarmup(){
        if(this.warming){this.warming.cancel();this.warming=null;}
    }
    invalidate(keep){
        this.freezeListening();this.gen++;this.changed.cancel();this.changed=cancellation();
        this.abandonWarmup();this.cancelDownloads(keep);
        if(!keep)this.cancelContinuation();
        this.o.cancel('player');return this.gen;
    }
    valid(item){return item && item.type==='track' && /^\d{1,24}$/.test(String(item.id)) && item.available!==false;}
    offlineMode(){
        const offline=this.o.offline;
        return !!offline && (offline.preferences ? offline.preferences() : offline.snapshot()).mode==='offline';
    }
    eligible(item,offline){
        if(!this.valid(item))return false;
        if(!(offline===undefined?this.offlineMode():offline))return true;
        if(this.o.offline.has(item.id))return true;
        return Array.from(this.files.values()).some(record=>{if(record.id!==item.id || record.scope!==this.scope())return false;try{return fs.lstatSync(record.path).isFile();}catch(e){return false;}});
    }
    normalize(items){return items.slice(0,1000).filter(i=>i && i.type==='track' && /^\d{1,24}$/.test(String(i.id))).map(i=>({type:'track',id:String(i.id),title:String(i.title||'Без названия').slice(0,500),artist:String(i.artist||'').slice(0,500),artistId:/^\d{1,24}$/.test(String(i.artistId))?String(i.artistId):'',durationMs:Math.max(0,Math.min(86400000,Number(i.durationMs)||0)),cover:String(i.cover||'').slice(0,1800),available:i.available!==false,liked:i.liked===true,albumId:String(i.albumId||''),albumTitle:String(i.albumTitle||'').slice(0,500)}));}
    async play(items,index,radio,context){
        const normalized=this.normalize(items||[]),pos=Math.floor(Number(index)||0);
        if(!normalized[pos])throw U.error('В очереди нет этого трека.','BAD_REQUEST');
        if(!this.valid(normalized[pos]))throw U.error('Этот трек недоступен для прослушивания.','UNAVAILABLE');
        this.feedback('skip');this.freezeListening();this.listenedMs=0;
        this.cancelContinuation();this.remainder=[];this.shufflePlan=[];this.history=[];
        this.items=normalized;this.queueRevision++;this.index=pos;this.radio=radio||null;this.context=context||null;this.trackQuality=this.o.quality();
        if(radio)normalized.forEach(i=>this.waveTracks.set(i,radio));
        this.queue();
        return this.load(0,true);
    }
    canSwitch(){return !!(this.media && (this.state==='playing' || (this.state==='loading' && this.replacing)));}
    async load(ms,takeSource,retain,requestedAt){
        const start=requestedAt===undefined?nowMs():requestedAt,item=this.item();
        if(!item)return;
        this.updateWindow();
        const gen=this.invalidate(this.wanted),changed=this.changed.promise;
        this.diagnostic('stage',{stage:'release',gen,ms,retain:!!retain,track:String(item.id)});
        this.replacing=!!retain;
        this.elapsed=ms;this.total=item.durationMs;this.state='loading';this.error='';this.nativeClock=null;this.emit();
        return this.enqueue(async()=>{
            if(!this.current(gen))return;
            let stage='release';
            try{
                if(!retain){await this.audio.release();this.media=null;}
                if(!this.current(gen))return;
                const timing={start:start},quality=this.trackQuality||this.o.quality(),fileStart=nowMs();
                stage='file';this.diagnostic('stage',{stage,quality,gen});
                const file=await Promise.race([this.file(item.id,quality,timing),changed]);
                if(!this.current(gen))return;
                timing.fileMs=nowMs()-fileStart;
                this.source=file.source||null;
                stage='prepare';this.diagnostic('stage',{stage,gen,codec:this.source&&this.source.codec,bytes:file.bytes,cache:timing.file});
                let media={path:file.path,offsetMs:0,targetMs:ms,durationMs:file.durationMs||item.durationMs,totalMs:file.durationMs||item.durationMs,prerollMs:0,frameMs:26.2};
                const prepared=this.prepareMedia?await this.prepareMedia(file,ms,gen,changed):null;
                if(!this.current(gen))return;
                if(prepared)media=prepared;
                else if(ms>0){
                    const fragment=path.join(path.dirname(file.path),'seek-'+gen+'.mp3');
                    const writing=this.o.call('segment',{source:file.path,path:fragment,ms:ms},'player');
                    this.segments.set(fragment,writing);this.fragments.add(fragment);
                    const closed=()=>{
                        this.segments.delete(fragment);
                        if(!this.current(gen)){U.remove(fragment);this.fragments.delete(fragment);}
                    };
                    const result=await Promise.race([writing.then(value=>{closed();return value;},e=>{closed();throw e;}),changed]);
                    if(!this.current(gen))return;
                    media=Object.assign({path:fragment},result);
                    this.o.log('mp3 fragment: target='+Math.round(ms)+' audible='+Math.round(media.audibleMs)+' offset='+Math.round(media.offsetMs)+' primerFrames='+media.primerFrames);
                }
                this.openingFile=media.path;
                stage='handoff';
                if(takeSource && !retain){await this.o.handoff(()=>this.current(gen));if(!this.current(gen))return;}
                stage='open';this.diagnostic('stage',{stage,gen,retain:!!retain});
                await this.open(media,gen,retain,takeSource,timing);
                if(this.current(gen) && this.state==='playing'){
                    if(ms===0)this.feedback('trackStarted');
                    this.prefetch(gen);
                    if(this.audio.enableButtons)Promise.resolve().then(()=>this.audio.enableButtons(()=>this.current(gen) && this.state==='playing'))
                        .catch(e=>this.o.log('media buttons: '+e.message));
                    this.trim();
                }
            }catch(e){
                if(this.current(gen)){
                    const failedStage=stage==='open'&&this.diagnosticStage&&this.diagnosticStage.gen===gen?this.diagnosticStage.stage:stage;
                    this.diagnostic('failure',{stage:failedStage,gen},e);
                    this.state='error';this.error=e.message;this.opening=false;this.o.log('player load '+item.id+' generation='+gen+': '+e.message);await this.audio.release().catch(()=>{});
                    if(this.current(gen))this.emit();
                }
            }finally{this.openingFile=null;}
        });
    }
    async file(id,quality,timing){
        quality=quality||this.o.quality();const key=this.fileKey(id,quality),scope=this.scope(),cached=this.files.get(key);
        if(timing)timing.file='ready';
        if(cached){try{const st=fs.lstatSync(cached.path);if(cached.scope===scope && st.isFile() && st.size>0)return cached;}catch(e){/* removed */}this.files.delete(key);}
        if(this.offlineMode()){
            const alternate=Array.from(this.files.values()).find(record=>{if(record.id!==id || record.scope!==scope)return false;try{return fs.lstatSync(record.path).isFile();}catch(e){return false;}});
            if(alternate)return alternate;
        }
        for(const job of this.downloads.values()){
            if(!job.cancelled && job.key===key && job.scope===scope){if(timing)timing.file='pending';return job.promise;}
        }
        if(timing)timing.file='prepare';
        const serial=++this.downloadSerial,dir=path.join(this.o.cacheDir,key+'-'+serial),file=path.join(dir,'audio.mp3');
        const uid=this.o.uid();fs.mkdirSync(dir,0o711);this.directories.add(dir);fs.chmodSync(dir,0o711);
        if(process.getuid()===0 && uid!==0)fs.chownSync(dir,uid,uid);
        // A download belongs to its track/account, not to the decoder generation.
        // A skip can adopt the same in-flight prefetch; stop cancels it by owner.
        const job={id:id,key:key,scope:scope,dir:dir,owner:'player-file-'+serial,cancelled:false,promise:null};
        job.promise=(async()=>{
            const library=this.o.offline;
            if(library){
                job.libraryWaiting=true;
                try{await library.beforePlayback(id,quality);}finally{job.libraryWaiting=false;}
                if(job.cancelled || this.scope()!==scope)throw U.error('Трек отменён.','CANCELLED');
                const local=await library.materialize(id,quality,file);
                if(local)return local;
            }
            if(job.cancelled || this.scope()!==scope)throw U.error('Трек отменён.','CANCELLED');
            return this.o.call('download',{id:id,path:file,quality:quality},job.owner);
        })().then(result=>{
            if(job.cancelled || this.scope()!==scope)throw U.error('Трек отменён.','CANCELLED');
            const st=fs.lstatSync(file);if(!st.isFile() || st.size<=0 || st.size>64*1024*1024)throw U.error('Не удалось подготовить аудиотрек.','MEDIA');
            const record={path:file,id:id,key:key,scope:scope,source:result.source||null,durationMs:Number(result.durationMs)||0};
            this.files.set(key,record);return record;
        });
        this.downloads.set(job.owner,job);
        try{return await job.promise;}
        catch(e){U.remove(dir);this.directories.delete(dir);throw e;}
        finally{this.downloads.delete(job.owner);}
    }
    async open(media,gen,retain,takeSource,timing){
        this.opening=true;this.openingFile=media.path;this.sawPlay=false;
        try{
            this.diagnostic('stage',{stage:'init',gen});
            await this.audio.init();if(!this.current(gen))return;
            let before;
            const dispatch=()=>{timing.sent=nowMs();this.diagnostic('stage',{stage:'playFile',gen});};
            this.diagnostic('stage',{stage:'connect',gen,retain:!!retain});
            if(retain)before=await this.audio.replay(media.path,()=>this.current(gen),media,dispatch);
            else{
                if(takeSource)await this.audio.dropLeftovers(()=>this.current(gen));if(!this.current(gen))return;
                await this.audio.play(media.path,()=>this.current(gen),media,dispatch);
            }
            if(!this.current(gen))return;
            if(retain && !before)throw new Error('Нет исходных показаний штатного плеера.');
            const ack=nowMs(),connection=this.audio.connId;
            this.diagnostic('stage',{stage:'confirm',gen,conn:connection});
            const at=await confirmStart(this.audio,media,()=>this.current(gen),this.o.audioOptions,this.o.log,before);
            if(!this.current(gen) || !at)return;
            // confirmStart just read PLAY and the target path. Only route ownership is still outstanding.
            this.diagnostic('stage',{stage:'route',gen,conn:connection});
            const owned=this.audio.route?await this.audio.route(connection):!retain || await this.audio.ownsConnection();
            this.diagnostic('stage',{stage:'route',gen,conn:connection,confirmed:!!owned});
            if(!owned)throw new Error('Штатный аудиоканал ЯDrive уже недоступен.');
            if(!this.current(gen))return;
            this.media=media;
            this.diagnostic('stage',{stage:'identify',gen});
            if(this.audio.identifyFile)await this.audio.identifyFile(true);
            if(!this.current(gen))return;
            this.nativeClock={elapsed:at.elapsed,at:Date.now()};this.sawPlay=true;
            this.elapsed=Math.max(0,Math.min(media.totalMs,at.elapsed+media.offsetMs));this.total=media.totalMs;this.state='playing';this.playingSince=Date.now();this.emit();
            this.diagnostic('stage',{stage:'ready',gen,conn:connection,ms:nowMs()-timing.start});
            const end=nowMs();
            this.o.log('playback latency gen='+gen+' retained='+!!retain+' file='+timing.file+' fileMs='+timing.fileMs+
                (timing.sent===undefined?'':' toPlayFileMs='+(timing.sent-timing.start)+' ackMs='+(ack-timing.sent))+
                ' verifyMs='+(end-ack)+' totalMs='+(end-timing.start));
        }finally{this.opening=false;this.openingFile=null;}
    }
    async pause(){
        if(this.state!=='playing' && this.state!=='loading')return;
        this.invalidate();this.state='paused';this.emit();
        const draining=this.drainWorkers();
        await this.enqueue(async()=>{await this.audio.release();this.media=null;});
        await draining;this.trim();
    }
    resume(){if(this.state!=='paused' && this.state!=='error' && !(this.state==='idle' && this.item()))return Promise.resolve();return this.load(this.elapsed,true);}
    toggle(){return this.state==='playing' || this.state==='loading'?this.pause():this.resume();}
    acceptsControls(){return this.state==='playing' || this.audio.streaming===true && this.canSwitch();}
    async wheel(command,generation,origin){
        this.o.log('media controls: '+(origin||'wheel')+' '+command+' generation='+generation+' current='+this.gen+' state='+this.state);
        if(generation!==this.gen || !this.acceptsControls() || !this.item()){
            this.o.log('media controls: '+(origin||'wheel')+' ignored: '+(generation!==this.gen?'generation changed':'no playing item'));return;
        }
        const gen=this.gen;
        if(!this.audio.ownsConnection || !await this.audio.ownsConnection()){
            this.o.log('media controls: '+(origin||'wheel')+' rejected: audio ownership unconfirmed');return;
        }
        if(gen!==this.gen || !this.acceptsControls()){
            this.o.log('media controls: '+(origin||'wheel')+' ignored: playback changed during ownership check');return;
        }
        const input=origin||'wheel',last=this.lastControl,now=Date.now();
        if(last && last.input!==input && last.command===command && last.generation!==gen && now-last.at<400){
            this.lastControl=null;this.o.log('media controls: duplicate '+input+' '+command);return;
        }
        this.lastControl={input,command,at:now,generation:gen};
        return command==='next'?this.next(true):this.previous();
    }
    async controlsOwned(generation){
        if(generation!==this.gen || this.state!=='playing' || !this.item() || !this.audio.ownsConnection)return false;
        const owned=await this.audio.ownsConnection();
        return !!owned && generation===this.gen && this.state==='playing';
    }
    async hudTurn(delta,generation){
        if(!Number.isInteger(delta) || Math.abs(delta)>5 || !await this.controlsOwned(generation))return;
        this.o.emit({ev:'hud',delta:delta,generation:this.gen,revision:this.queueRevision});
    }
    async hudSelect(index,id,revision,generation){
        if(revision!==this.queueRevision || !Number.isInteger(index) || !this.valid(this.items[index]) || this.items[index].id!==id)return;
        if(!await this.controlsOwned(generation) || revision!==this.queueRevision || !this.items[index] || this.items[index].id!==id)return;
        return this.queuePlay(index);
    }
    seek(ms){
        if(!this.item())return Promise.resolve();
        ms=Math.min(Math.max(0,Math.floor(Number(ms)||0)),Math.max(0,this.total-1000));
        if(this.state==='paused'){this.invalidate();this.elapsed=ms;this.emit();return Promise.resolve();}
        return this.load(ms,false,this.canSwitch());
    }
    forwardItems(offline){
        const current=this.item();
        if(!current)return [];
        if(this.shuffle){
            this.shufflePlan=this.shufflePlan.filter(i=>i!==current && this.items.includes(i) && this.eligible(i,offline));
            if(this.shufflePlan.length<LOOKAHEAD){
                const choices=this.items.filter(i=>i!==current && !this.shufflePlan.includes(i) && this.eligible(i,offline));
                while(this.shufflePlan.length<LOOKAHEAD && choices.length){
                    const pick=choices.length===1?0:Math.floor(Math.random()*choices.length);
                    this.shufflePlan.push(choices.splice(pick,1)[0]);
                }
            }
            return this.shufflePlan.slice();
        }
        const ahead=[];
        for(let step=1;step<this.items.length && ahead.length<LOOKAHEAD;step++){
            const pos=this.index+step;
            if(pos>=this.items.length && (this.repeat!=='all' || this.canExtend(offline)))break;
            const item=this.items[pos%this.items.length];
            if(this.eligible(item,offline))ahead.push(item);
        }
        return ahead;
    }
    previousItem(offline){
        if(this.shuffle){
            while(this.history.length){
                const previous=this.history[this.history.length-1];
                if(this.items.includes(previous) && this.eligible(previous,offline))return previous;
                this.history.pop();
            }
        }
        for(let step=1;step<this.items.length;step++){
            const index=this.index-step;
            if(index<0 && this.repeat!=='all')break;
            const item=this.items[(index+this.items.length)%this.items.length];
            if(this.eligible(item,offline))return item;
        }
        return null;
    }
    nextIndex(manual){
        if(!this.item())return -1;
        if(!manual && this.repeat==='one')return this.index;
        const offline=this.offlineMode(),next=this.forwardItems(offline)[0];
        if(next)return this.items.indexOf(next);
        return this.repeat==='all' && !this.canExtend(offline) && this.eligible(this.item(),offline)?this.index:-1;
    }
    select(index,back){
        const old=this.item(),target=this.items[index];
        if(this.shuffle && old!==target){
            this.shufflePlan=this.shufflePlan.filter(i=>i!==target && i!==old);
            if(back){
                if(this.history[this.history.length-1]===target)this.history.pop();
                this.shufflePlan.unshift(old);this.shufflePlan.length=Math.min(LOOKAHEAD,this.shufflePlan.length);
            }else{
                this.history.push(old);if(this.history.length>1000)this.history.shift();
            }
        }
        this.freezeListening();this.listenedMs=0;this.index=index;this.trackQuality=this.o.quality();this.queue();
    }
    canExtend(offline){
        return !!((this.remainder && this.remainder.length) || this.radio || (this.context && this.context.more)) &&
            !(offline===undefined?this.offlineMode():offline);
    }
    shortQueue(){
        let available=0;
        for(let i=this.index+1;i<this.items.length;i++)if(this.valid(this.items[i]) && ++available>=LOOKAHEAD)return false;
        return true;
    }
    cancelContinuation(){
        const job=this.continuation;
        this.continuation=null;
        if(job)this.o.cancel(job.owner);
    }
    appendItems(items){
        const current=this.item(),previous=this.previousItem(false);
        let excess=this.items.length+items.length-1000;
        if(excess>0){
            // Discard spent entries first, preserving the selected occurrence and its prepared neighbors.
            const keep=new Set([current,previous].concat(this.shufflePlan));
            this.items=this.items.filter((item,i)=>{
                if(excess>0 && !keep.has(item) && (i<this.index || !this.valid(item))){excess--;return false;}
                return true;
            });
            this.index=this.items.indexOf(current);
        }
        const added=items.slice(0,1000-this.items.length);
        this.remainder=items.slice(added.length);
        if(added.length){
            this.items=this.items.concat(added);this.queueRevision++;
            this.updateWindow();this.cancelDownloads(this.wanted);this.queue();this.emit();
        }
        return added.length;
    }
    extendQueue(){
        if(this.continuation)return this.continuation.promise;
        if(this.remainder && this.remainder.length)return Promise.resolve(this.appendItems(this.remainder));
        const radio=this.radio,context=this.context,scope=this.scope();
        const job={owner:'player-queue-'+(++this.downloadSerial)};
        this.continuation=job;this.queueReads.add(job);
        const args=radio?{session:radio.session,queue:this.items.slice(-100).map(i=>i.id)}:
            Object.assign({},context,{page:(Number(context.page)||0)+1});
        job.promise=(async()=>{
            try{
                const more=await this.o.call(radio?'wave':'browse',args,job.owner);
                if(this.continuation!==job || scope!==this.scope())return 0;
                const items=this.normalize(more.items||[]).filter(i=>this.valid(i));
                if(radio){
                    this.radio={session:more.session||radio.session,batch:more.batch};
                    items.forEach(i=>this.waveTracks.set(i,this.radio));
                }else this.context=Object.assign({},context,{page:more.page===undefined?args.page:more.page,more:!!more.more});
                if(!items.length && (radio || this.context.more))throw U.error('Яндекс не вернул следующие треки.','QUEUE_EMPTY');
                return this.appendItems(items);
            }catch(e){
                // A boundary consumer observes the same failure, including an ambiguous Wave POST.
                job.failed=true;throw e;
            }finally{
                this.queueReads.delete(job);
                if(this.continuation===job && !job.failed)this.continuation=null;
            }
        })();
        return job.promise;
    }
    async next(manual){
        if(!this.item())return;
        const start=nowMs(),retain=this.canSwitch();
        let next=this.nextIndex(!!manual);
        this.feedback(manual?'skip':'trackFinished');
        if(next<0 && this.canExtend()){
            const gen=this.invalidate(this.wanted);
            this.state='loading';this.replacing=retain;this.emit();
            try{
                await Promise.race([this.extendQueue(),this.changed.promise]);
                if(!this.current(gen))return;
                next=this.nextIndex(!!manual);
            }catch(e){
                if(this.current(gen)){
                    this.cancelContinuation();this.state='error';this.error=e.message;this.emit();
                    await this.enqueue(()=>this.current(gen) && this.audio.release());
                }
                return;
            }
        }
        if(next<0){if(manual)this.o.emit({ev:'notice',message:'Конец очереди'});return this.stop(false);}
        this.select(next,false);return this.load(0,true,retain,start);
    }
    previous(){
        if(!this.item())return Promise.resolve();
        const previous=this.previousItem(this.offlineMode());
        return previous?this.queuePlay(this.items.indexOf(previous),true):this.seek(0);
    }
    queuePlay(index,back){
        const start=nowMs();index=Math.floor(Number(index));
        if(!Number.isInteger(index) || !this.valid(this.items[index]))throw U.error('Трек отсутствует или недоступен.','BAD_REQUEST');
        if(!this.eligible(this.items[index]))throw U.error('Этот трек не скачан для офлайн-прослушивания.','OFFLINE');
        const retain=this.canSwitch();this.feedback('skip');this.select(index,back);return this.load(0,true,retain,start);
    }
    add(items,where){
        if(where!=='next' && where!=='end')throw U.error('Неизвестное положение в очереди.','BAD_REQUEST');
        const normalized=this.normalize(items||[]).filter(i=>this.valid(i));
        if(!normalized.length)throw U.error('Нет доступных треков для очереди.','BAD_REQUEST');
        if(this.items.length+normalized.length>1000)throw U.error('Очередь ограничена 1000 треками.','QUEUE_FULL');
        const at=where==='next'?Math.max(0,this.index+1):this.items.length;
        this.items.splice.apply(this.items,[at,0].concat(normalized));
        this.queueRevision++;
        if(this.radio)this.cancelContinuation();
        if(where==='next' && this.shuffle)this.shufflePlan=normalized.concat(this.shufflePlan).slice(0,LOOKAHEAD);
        this.prepareChanged(true);
        this.queue();this.emit();this.o.emit({ev:'notice',message:where==='next'?'Будет играть следующим':'Добавлено в конец очереди'});
    }
    feedback(event){
        const radio=this.radio && this.waveTracks.get(this.item());
        if(!radio)return;
        const played=this.listenedMs+(this.playingSince===null?0:Math.max(0,Date.now()-this.playingSince));
        this.o.call('feedback',{session:radio.session,batch:radio.batch,event:event,id:this.item().id,elapsed:played,positionMs:this.elapsed},'feedback').catch(()=>{});
    }
    onTime(value){
        if(!value || !(value.total>1) || !Number.isFinite(value.elapsed))return;
        if(this.opening || this.state!=='playing')return;
        const m=this.media,last=this.nativeClock;
        if(!m || !last || Math.abs(value.total-m.durationMs)>Math.max(100,m.frameMs*4) || value.elapsed<last.elapsed ||
            value.elapsed>last.elapsed+Math.max(2000,Date.now()-last.at+600) || value.elapsed>m.durationMs+1000)return;
        this.nativeClock={elapsed:value.elapsed,at:Date.now()};
        this.elapsed=Math.max(0,Math.min(m.totalMs,value.elapsed+m.offsetMs));this.total=m.totalMs;
        if(!this.lastTime || Date.now()-this.lastTime>=240){this.lastTime=Date.now();this.o.emit({ev:'time',elapsed:this.elapsed,total:this.total});}
    }
    async onState(value){
        if(value==='PLAYER_STATE_PLAY')this.sawPlay=true;
        if(this.opening || this.state!=='playing' || value!=='PLAYER_STATE_STOP' || !this.sawPlay)return;
        const gen=this.gen;
        try{if(await this.audio.currentState()!=='PLAYER_STATE_STOP')return;}catch(e){return;}
        if(!this.current(gen) || this.opening || this.state!=='playing' || !this.sawPlay)return;
        this.sawPlay=false;
        if(this.total>0 && this.total-this.elapsed<=2000)this.next(false).catch(()=>{});
        else{this.invalidate();this.state='paused';this.emit();}
    }
    onError(value){
        if(value==='NO_ERROR' || value==='ITEM_CHANGE_DELAYED' || this.opening || this.state!=='playing')return;
        this.invalidate();this.state='error';this.error='Аудиоплеер BMW не смог воспроизвести трек.';this.emit();
        this.enqueue(()=>this.audio.release()).catch(()=>{});
    }
    updateWindow(){
        if(!this.shuffle){this.shufflePlan=[];this.history=[];}
        const current=this.item(),offline=this.offlineMode(),ahead=this.forwardItems(offline),previous=this.previousItem(offline);
        this.neighbors=previous?ahead.concat(previous):ahead;
        const quality=this.o.quality();
        this.wanted=new Set(this.neighbors.map(i=>this.fileKey(i.id,quality)));
        if(current)this.wanted.add(this.fileKey(current.id,this.trackQuality));
        if(!this.o.prepareArtwork)return;
        const prior=this.artwork;
        this.artwork=new Set([current].concat(this.neighbors).filter(Boolean));
        this.artwork.forEach(item=>{
            if(prior.has(item))return;
            setImmediate(()=>{
                if(this.artwork.has(item))Promise.resolve().then(()=>this.o.prepareArtwork(item)).catch(()=>{});
            });
        });
    }
    prepareChanged(){
        this.abandonWarmup();
        if(!this.item())return;
        this.updateWindow();
        if(this.offlineMode())this.cancelContinuation();
        if(this.state!=='playing' && this.state!=='loading')return;
        this.cancelDownloads(this.wanted);
        if(this.state==='playing'){this.prefetch(this.gen);this.trim();}
    }
    async prefetch(gen){
        if(!this.current(gen) || this.state!=='playing')return;
        if(this.warming)return this.warming.work;
        const run=cancellation(),quality=this.o.quality(),attempted=new Set();
        this.warming=run;
        const active=()=>this.warming===run && this.current(gen) && this.state==='playing';
        const warm=async()=>{
            while(active()){
                const item=this.neighbors.find(i=>!attempted.has(i.id));
                if(!item)return;
                attempted.add(item.id);
                try{await Promise.race([this.file(item.id,quality),run.promise]);}
                catch(e){/* A foreground request can retry a failed prefetch. */}
            }
        };
        run.work=(async()=>{
            while(active()){
                const refill=this.canExtend() && this.shortQueue()?this.extendQueue():null;
                const filled=refill && Promise.race([refill,run.promise]).catch(e=>{this.o.log('queue prefetch: '+e.message);return 0;});
                const results=await Promise.all([warm(),filled]);
                if(!results[1])break;
            }
            if(active())this.trim();
        })().catch(e=>this.o.log('player prefetch: '+e.message));
        return run.work;
    }
    drainWorkers(){
        const writers=Array.from(this.downloads.values(),job=>job.promise).concat(Array.from(this.segments.values()));
        return Promise.all(writers.concat(Array.from(this.queueReads,job=>job.promise)).map(p=>p.catch(()=>{})));
    }
    trim(){
        const live=new Set(this.audio.ownedFiles || []);
        if(this.media)live.add(this.media.path);
        if(this.openingFile)live.add(this.openingFile);
        this.segments.forEach((p,file)=>live.add(file));
        const dirs=new Set(Array.from(live,p=>path.dirname(p)));
        this.downloads.forEach(job=>dirs.add(job.dir));
        const scope=this.scope();
        const offlineIds=this.offlineMode()?new Set([this.item()].concat(this.neighbors).filter(Boolean).map(i=>i.id)):null;
        this.files.forEach((record,key)=>{
            const dir=path.dirname(record.path);
            if(dirs.has(dir) || (record.scope===scope && (this.wanted.has(key) || (offlineIds && offlineIds.has(record.id)))))dirs.add(dir);
            else this.files.delete(key);
        });
        this.directories.forEach(dir=>{
            if(!dirs.has(dir)){U.remove(dir);this.directories.delete(dir);}
        });
        this.fragments.forEach(file=>{
            if(!live.has(file)){U.remove(file);this.fragments.delete(file);}
        });
    }
    stop(clear){
        this.invalidate();this.state='idle';this.error='';this.elapsed=0;this.total=0;this.nativeClock=null;
        this.artwork.clear();this.neighbors=[];this.wanted.clear();
        if(clear!==false){this.items=[];this.index=-1;this.radio=null;this.context=null;this.remainder=[];this.history=[];this.shufflePlan=[];this.trackQuality=null;this.queueRevision++;}
        this.emit();this.queue();
        const draining=this.drainWorkers();
        return this.enqueue(async()=>{
            await this.audio.release();await draining;this.media=null;this.source=null;this.files.clear();
            this.directories.forEach(dir=>U.remove(dir));this.directories.clear();this.fragments.clear();
        });
    }
}
module.exports={Player:Player};
