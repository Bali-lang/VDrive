'use strict';
const crypto=require('crypto'),path=require('path'),fs=require('fs');
const unwrap=(v,k)=>v && Object.prototype.hasOwnProperty.call(v,k)?v[k]:v;
const {provesFile,validMarker,identity}=require('./audio_identity');
function matches(r,h){return r && r.mainConnectionID===h.id && r.sourceID===1046 && r.sinkID===1024;}
function connected(list,h){
    if(!Array.isArray(list))return false;
    const active=list.filter(r=>r && r.sourceID===1046 && r.sinkID===1024 &&
        r.connectionState!==4 && r.connectionState!=='CS_DISCONNECTED');
    return active.length===1 && matches(active[0],h) &&
        (active[0].connectionState===2 || active[0].connectionState==='CS_CONNECTED');
}
async function rows(h){const k='listOfMainConnections';return unwrap(await h.cc.getValue(k,600),k);}
class BackgroundButtons {
    constructor(d){this.d=d;this.questions=new Map();this.revision=0;this.transfer=null;this.checking=false;}
    note(step){
        if(!this.d.opts || !this.d.opts.stateDir)return;
        try{
            const file=path.join(this.d.opts.stateDir,'background-buttons.json');
            this.notes=(this.notes || []).slice(-31);
            this.notes.push({at:Date.now(),step:step});
            fs.writeFileSync(file+'.tmp',JSON.stringify(this.notes),{mode:0o600});
            fs.renameSync(file+'.tmp',file);
        }catch(e){/* Diagnostics are best effort. */}
    }
    routeUpdate(value) {
        const rs=unwrap(value,'listOfMainConnections');
        if(!Array.isArray(rs))return;
        const state=JSON.stringify(rs.filter(r=>r && (r.sinkID===1024 || r.sinkID===1)).map(r=>[r.mainConnectionID,r.sourceID,r.sinkID,r.connectionState]).sort());
        if(this.routeState!==state){this.routeRevision=(this.routeRevision || 0)+1;this.routeState=state;}
    }
    center(direction){
        const d=this.d,c=d.cur;
        if(c && !d.client)this.press({direction,id:c.id,generation:d.gen}).catch(()=>this.note('center-error'));
    }
    forwarded(direction) {
        const d=this.d, c=d.cur;
        if (!c || c.stopped || d.state!=='playing') return;
        const a=c.live && d.live.session ? d.live.session.audio : d.audio;
        if (!a || !Number.isInteger(a.connId) || !a.activeFile) return;
        this.forward={direction,gen:d.gen,client:d.client,id:a.connId,file:a.activeFile,at:Date.now(),routeRevision:this.routeRevision};
        this.note('mp40-'+direction);
        if ((!d.client || this.viewHidden) && !this.checking)
            this.press({direction,id:c.id,generation:d.gen}).catch(()=>this.note('native-error'));
    }
    view(value) {
        if (value==='hidden' || value==='covered') {this.viewHidden=true;this.viewEpoch=(this.viewEpoch||0)+1;}
        if (value==='visible' || value==='focused') this.viewHidden=false;
        this.note(value);
    }
    selected(client,continuation){
        if(this.d.client!==client)return Promise.resolve(null);
        if(!client)return Promise.resolve({serviceOnly:true,revision:this.revision});
        const ticket=crypto.randomBytes(10).toString('hex');
        return new Promise(resolve=>{
            const timer=setTimeout(()=>{this.questions.delete(ticket);this.note('gui-timeout');resolve(null);},2000);
            this.questions.set(ticket,{client,revision:this.revision,answer:source=>{clearTimeout(timer);this.questions.delete(ticket);resolve(source);}});
            this.d.emit({ev:'background_source',ticket,continuation:!!continuation});
        });
    }
    answer(m){
        const q=this.questions.get(m.ticket);
        if(q && q.client===this.d.client && !m.source)this.note('gui-'+(['unavailable','empty','foreign','changed','error','hidden'].includes(m.reason)?m.reason:'unknown'));
        if(!q || q.client!==this.d.client)return;
        if(q.revision!==this.revision)return q.answer(null);
        if(typeof m.source==='string' && m.source && m.source.length<=404)return q.answer({id:m.source,revision:q.revision});
        q.answer(m.reason==='unavailable'?{unavailable:true,revision:q.revision}:
            m.reason==='foreign'?{foreign:true,revision:q.revision}:null);
    }
    changed(){
        this.revision++;
        const d=this.d,client=d.client,c=d.cur,g=d.opts && d.opts.nativeGrant,revision=this.revision,session=d.opts && d.opts.idleSession;
        if(client && c && g && !(session && session.reply)){
            const result=this.selected(client,true).then(selected=>{
                if(selected && selected.foreign && selected.revision===revision && this.revision===revision &&
                        d.client===client && d.cur===c && d.opts.nativeGrant===g && d.opts.idleSession===session){
                    g.strictRelease=true;
                    d.stop('idle').catch(e=>d.log(e.message));
                    return true;
                }
                return false;
            }).catch(()=>false);
            this.sourceDeparture={revision,result};
        }
        const h=this.transfer;
        if(!h)return;
        if(h.foreground)return; // Its source epoch is checked again immediately before playFile.
        if(h.rechecking){h.recheckAgain=true;return;}
        h.rechecking=true;
        this.selected(h.client).then(source=>{
            if(this.transfer===h && (!source || source.id!==h.source))return this.d.stop('idle');
        }).catch(()=>{}).then(()=>{h.rechecking=false;if(h.recheckAgain && this.transfer===h){h.recheckAgain=false;this.changed();}});
    }
    history(h){
        const w=this.d.opts && this.d.opts.frontWatch;
        if(!w || !w.ready)return null;
        const old=this.samples;
        if(old && old.id===h.id && old.file===h.file && old.opened===h.opened && old.grant===h.grant &&
                old.gen===h.gen && old.client===h.client && old.mp===h.mp && old.watch===w &&
                old.route===this.routeRevision && old.source===this.revision)return old;
        return this.samples={watch:w,points:[],id:h.id,file:h.file,opened:h.opened,grant:h.grant,
            gen:h.gen,client:h.client,mp:h.mp,route:this.routeRevision,source:this.revision};
    }
    warm(){
        const d=this.d,c=d.cur,now=Date.now();
        if(this.warming || this.checking || this.transfer || (d.client && !this.viewHidden) ||
                !c || c.stopped || d.state!=='playing' || d.paused ||
                !d.opts.frontWatch || !d.opts.frontWatch.ready || now<(this.nextSample || 0))return;
        const live=c.live && d.live && d.live.session;
        if(c.live && (!live || !live.confirmed || live.opening))return;
        const a=live?live.audio:d.audio;
        if(!a || !a.grant || a.grant.revoked || a.grant!==d.opts.nativeGrant || !a.activeFile)return;
        const h=this.handle(a);h.gen=d.gen;
        const history=this.history(h);
        this.warming=true;this.nextSample=now+850;
        Promise.resolve(d.opts.frontProxy).then(p=>require('./front_playback').observe(p,a.mp,
            ()=>this.samples===history && d.gen===h.gen && d.cur===c && a.activeFile===h.file &&
                a.grant===h.grant && !h.grant.revoked && d.client===h.client,history))
            .catch(()=>{}).then(()=>{this.warming=false;});
    }
    async proof(h,current,continuation){
        if(!current() || !h.file || !path.isAbsolute(h.file))return null;
        if(h.foreground){
            const focus=()=>current() && !!h.client && this.d.client===h.client && !this.viewHidden &&
                h.viewEpoch===(this.viewEpoch||0) && this.revision===h.sourceRevision;
            const idle=require('./idle_route');
            if(!await idle.heldPlayback(this.d.opts,h,focus)){
                const played=h.oldLive && h.oldLive.playedWindow;
                // TV can still be playing at selection and reach EOF while the video loads.
                const sameChoice=()=>focus() && this.transfer===h && h.choiceFocus &&
                    this.d.opts.idleSession===h.choiceFocus && h.choiceFocus.foreground() &&
                    h.routeRevision===(this.d.opts.routeRevision||0);
                const prior=!h.liveEnd && played && played.sourceRevision===this.revision && sameChoice() ? played : null;
                if(!prior && (!h.liveEnd || h.liveEnd.file!==h.file))return null;
                if(!await idle.liveWindow({grant:h.grant,opts:this.d.opts,activeFile:h.file,opened:h.opened,
                    activeMarker:h.marker,connId:h.id,cc:h.cc,mp:h.mp},prior?sameChoice:focus,h.liveEnd,
                    h.terminalChoice && this.d.opts.idleSession===h.terminalChoice && h.terminalChoice.foreground(),prior))return null;
            }
            h.pathReported=true;
            return 'foreground';
        }
        if(h.stoppedByUs){
            const selected=await this.selected(h.client,true);
            const same=selected && selected.revision===h.sourceRevision &&
                (selected.id ? selected.id===h.source : (selected.serviceOnly || selected.unavailable) &&
                 h.source==='front:'+h.id && h.frontEpoch!==undefined && this.d.opts.frontWatch &&
                 this.d.opts.frontWatch.ready && this.d.opts.frontWatch.revision===h.frontEpoch &&
                 this.routeRevision===h.frontRevision);
            if(!same || !await require('./idle_route').heldPlayback(this.d.opts,h,current))return null;
            return current()?h.source:null;
        }
        const read=async k=>unwrap(await h.mp.getValue(k,600),k);
        const epoch=this.revision;
        const answers=await Promise.all([rows(h),read('playerState'),read('currentItemMetadata'),this.selected(h.client,continuation),read('currentItemPath').catch(()=>null)]);
        const result=answers,chosen=answers[3],rev=chosen && chosen.revision;
        let source=chosen && chosen.id;
        if(chosen && (chosen.unavailable || chosen.serviceOnly)) {
            const only=rs=>Array.isArray(rs) && connected(rs,h) && !rs.some(r=>r &&
                ![4,'CS_DISCONNECTED'].includes(r.connectionState) &&
                ((r.sinkID===1024 && !matches(r,h)) || r.sinkID===1));
            if(!only(result[0]) || !await require('./audio_identity').activeFile(h,result[1],result[4],result[2]))return null;
            const opts=this.d.opts || {},routeRevision=this.routeRevision;
            const intact=()=>current() && routeRevision===this.routeRevision &&
                (h.frontRevision===undefined || h.frontRevision===routeRevision) &&
                (!h.grant || (!h.grant.revoked && opts.nativeGrant===h.grant));
            const front=opts.frontProxy && await opts.frontProxy;
            const paused=continuation && result[1]==='PLAYER_STATE_PAUSE' && h.source==='front:'+h.id &&
                h.frontRevision!==undefined && h.frontRevision===routeRevision;
            const history=this.history(h),watch=history && history.watch,epoch=watch && watch.revision;
            if(watch && h.frontEpoch!==undefined && h.frontEpoch!==epoch)return null;
            const active=await require('./front_playback').confirm(front,h.mp,intact,paused,history);
            if(!intact() || (watch && watch.revision!==epoch) || active==='foreign')return null;
            if(active==='front' && (!h.source || h.source==='front:'+h.id)){
                h.frontRevision=routeRevision;
                if(watch)h.frontEpoch=epoch;
                source='front:'+h.id;
            }else{
                // Older firmware can identify the recipient through MP40 forwarding.
                if(!h.nativeForward && h.direction) {
                    const matches=()=>{
                        const t=this.forward;
                        return t && t.direction===h.direction && t.gen===h.gen && t.id===h.id &&
                            t.client===h.client && t.file===h.file && Date.now()-t.at<1200;
                    };
                    for(let i=0;i<8 && !matches() && current();i++)await new Promise(r=>setTimeout(r,50));
                    if(matches()){h.nativeForward=this.forward;this.forward=null;}
                }
                if(!h.nativeForward || !current() || !h.nativeForward.routeRevision ||
                        h.nativeForward.routeRevision!==this.routeRevision ||
                        (!continuation && Date.now()-h.nativeForward.at>18000))return null;
                source='mp40-forward:'+h.id;
            }
            if(!intact())return null;
        }
        if(!current() || !source || rev!==epoch || rev!==this.revision || (h.sourceRevision!==undefined && rev!==h.sourceRevision) || (h.source && source!==h.source))return null;
        if(!provesFile(result[2],h) && this.configChecked!==h.id) {
            this.configChecked=h.id;
            read('currentItemMetadataConfig').then(keys=>{
                if(Array.isArray(keys))this.d.log('background metadata requested: FILE_NAME='+keys.some(k=>k===16 || k==='FILE_NAME')+
                    ' DESCRIPTION='+keys.some(k=>k===42 || k==='DESCRIPTION'));
            }).catch(()=>{});
        }
        const eof=async state=>{
            if(state!=='PLAYER_STATE_STOP' || continuation || this.transfer!==h || h.request)return false;
            const time=await read('currentItemTime');
            return time && time.total>1000 && time.elapsed>=time.total-150 && time.elapsed<=time.total;
        };
        const states=continuation?['PLAYER_STATE_PLAY','PLAYER_STATE_PAUSE','PLAYER_STATE_STOP']:['PLAYER_STATE_PLAY'];
        if(!current() || !connected(result[0],h) || (!states.includes(result[1]) && !await eof(result[1])))return null;
        if(!await identity(result[2],h,result[1],result[4])){this.note('file-unconfirmed');return null;}
        const queries=[rows(h),read('playerState'),read('currentItemMetadata'),read('currentItemPath').catch(()=>null)];
        if(h.samePlayback)queries.push(read('currentItemTime').then(time=>({time,at:Date.now()})));
        const last=await Promise.all(queries);
        if(h.samePlayback)h.sample=last[1]==='PLAYER_STATE_PLAY'?last[4]:null;
        if(chosen && (chosen.unavailable || chosen.serviceOnly) && (!Array.isArray(last[0]) || last[0].some(r=>r &&
            ![4,'CS_DISCONNECTED'].includes(r.connectionState) && ((r.sinkID===1024 && !matches(r,h)) || r.sinkID===1))))return null;
        const witness=await identity(last[2],h,last[1],last[3]);
        h.pathReported=witness==='path' || provesFile(last[2],Object.assign({},h,{marker:null}));
        if(h.grant && h.grant.borrowed && !await require('./audio_identity').activeFile(h,last[1],last[3],last[2]))return null;
        const stateOK=states.includes(last[1]) || await eof(last[1]);
        if(!current() || (h.frontEpoch!==undefined && h.frontEpoch!==this.d.opts.frontWatch.revision) || (h.frontRevision!==undefined && h.frontRevision!==this.routeRevision) || (source.indexOf('mp40-forward:')===0 && h.nativeForward.routeRevision!==this.routeRevision) || rev!==this.revision || !connected(last[0],h) || !stateOK || !witness)return null;
        h.sourceRevision=rev;
        return source;
    }
    // The button press already established a moving FRONT track. While the next
    // item is prepared its route, source and FRONT notifications remain armed.
    // Refresh the display/selection, then take one fresh native snapshot at the
    // point of replacement. Without continuous observations use the full proof.
    async beforeSkip(h,current){
        const opts=this.d.opts || {},watch=opts.frontWatch;
        if(!h.direction || h.samePlayback || h.source!=='front:'+h.id || !watch || !watch.ready ||
                h.frontEpoch===undefined || !opts.routeNotifications || !h.grant)
            return this.proof(h,current,h.samePlayback);
        const intact=()=>current() && watch.ready && watch.revision===h.frontEpoch &&
            this.revision===h.sourceRevision && this.routeRevision===h.frontRevision &&
            opts.nativeGrant===h.grant && !h.grant.revoked;
        if(!intact())return false;
        const front=await opts.frontProxy;
        const [selected,display]=await Promise.all([this.selected(h.client),
            require('./front_playback').confirm(front,h.mp,intact,false,this.history(h))]);
        if(!intact() || !selected || selected.revision!==h.sourceRevision ||
                !(selected.serviceOnly || selected.unavailable) || display!=='front')return false;
        const read=async k=>unwrap(await h.mp.getValue(k,600),k);
        const [rs,state,meta,paths]=await Promise.all([rows(h),read('playerState'),read('currentItemMetadata'),read('currentItemPath')]);
        if(!intact() || !connected(rs,h) || state!=='PLAYER_STATE_PLAY' || rs.some(r=>r &&
                ![4,'CS_DISCONNECTED'].includes(r.connectionState) && (r.sinkID===1 || r.sinkID===1024 && !matches(r,h))))return false;
        const confirmed=await identity(meta,h,state,paths);
        h.pathReported=!!confirmed && await require('./audio_identity').activePath(h,state,paths);
        return !!confirmed && await require('./audio_identity').activeFile(h,state,paths,meta) && intact();
    }
    holdForeground(){
        const d=this.d,c=d.cur,live=c && c.live && d.live && d.live.session;
        const a=live?live.audio:d.audio;
        if(this.transfer || !d.client || this.viewHidden || !c || c.stopped || !a || !a.grant ||
            a.grant.revoked || a.grant!==d.opts.nativeGrant || (a.grant.borrowed ? !a.grant.last : !a.grant.seen) ||
            a.grant.lastPlayingFile!==a.activeFile || !a.activeFile || a.connId===null)return null;
        const h=Object.assign(this.handle(a),{foreground:true,foregroundSwitch:true,routeRevision:d.opts.routeRevision||0,viewEpoch:this.viewEpoch||0,
            dir:live?live.dir:c.dir,marker:a.activeMarker,metadataLease:a.metadataLease});
        h.source=undefined;h.frontRevision=undefined;h.sourceRevision=this.revision;
        this.transfer=h;
        a.connId=null;a.activeFile=null;a.metadataLease=null;a.backgroundManager=null;a.backgroundSource=null;
        if(live){d.live.detach(live);h.oldLive=live;}
        return h;
    }
    async holdCurrent(c,file){
        const d=this.d,a=d.audio,h=this.handle(a);
        const revision=d.opts.routeRevision || 0;
        const current=()=>!this.transfer && d.cur===c && !c.stopped && d.gen===c.gen &&
            d.client===h.client && a.activeFile===file && h.file===file && a.grant===h.grant &&
            (!h.foreground || (!this.viewHidden && h.viewEpoch===(this.viewEpoch||0))) &&
            (h.sourceRevision===undefined || this.revision===h.sourceRevision) &&
            h.grant && !h.grant.revoked && d.opts.nativeGrant===h.grant && a.connId===h.id &&
            revision===(d.opts.routeRevision || 0);
        if(!current())return null;
        h.dir=c.dir;h.metadataLease=a.metadataLease;h.samePlayback=true;h.routeRevision=revision;
        if(d.client && !this.viewHidden){
            h.foreground=true;h.source=undefined;h.viewEpoch=this.viewEpoch||0;h.sourceRevision=this.revision;
        }
        const ack=a.firstOpenAck;
        if(!h.grant.borrowed && h.grant.lastPlayingFile!==file && ack && ack.file===file &&
                Date.now()<ack.at+3500 && !await require('./idle_route').firstOpenVisible(h,current,ack.at+3500))
            return null;
        const source=await this.proof(h,current,true);
        if(!source || !current())return null;
        if(!h.foreground)h.source=source;
        this.transfer=h;
        a.connId=null;a.activeFile=null;a.metadataLease=null;a.backgroundManager=null;a.backgroundSource=null;
        return h;
    }
    async stopHeld(h,current){
        const valid=()=>this.transfer===h && !h.cancelled && current() &&
            this.d.opts.nativeGrant===h.grant && !h.grant.revoked;
        h.nativeStopped=false;
        if(!await this.proof(h,valid,true) || !await require('./idle_route').settled(h.grant) || !valid())return false;
        this.d.opts.stoppedAudioHolder=h;
        if(h.nativeStopped){h.stoppedByUs=true;h.stopObserved=true;return valid();}
        const ack=await h.mp.callMethod('sendButtonEvent',{button:'STOP',action:'PRESS'},3000);
        if(!ack || ack.EntError!=='OK' || !valid())return false;
        h.stoppedByUs=true;
        // STOP may retain our FD in PAUSE. Confirm the observed stop before waiting for the network.
        for(let i=0;i<6 && valid();i++){
            if(await require('./idle_route').heldPlayback(this.d.opts,h,valid)){
                h.stopObserved=true;return valid();
            }
            await new Promise(resolve=>setTimeout(resolve,50));
        }
        return false;
    }
    async press(m){
        this.note(m.direction==='next'?'press-next':'press-previous');
        const d=this.d,c=d.cur,client=d.client;
        if(this.checking || this.transfer || !c || c.stopped || c.id!==m.id || d.gen!==m.generation ||
           d.state!=='playing' || !['next','previous'].includes(m.direction) || d.queue[d.queueIndex]!==c.id)return;
        const index=d.queueIndex+(m.direction==='next'?1:-1);
        if(index<0 || index>=d.queue.length)return;
        const nextId=d.queue[index];
        const live=c.live && d.live.session;
        if(c.live && (!live || !live.confirmed || live.opening || live.seeking))return;
        const audio=live?live.audio:d.audio;
        if(!audio || !Number.isInteger(audio.connId) || audio.connId<0 || !audio.activeFile || d.switching || d.streamWait || d.headWait)return;
        const h={id:audio.connId,grant:audio.grant,direction:m.direction,gen:d.gen,file:audio.activeFile,opened:audio.opened,cc:audio.cc,mp:audio.mp,client:client,
            cacheDir:d.opts && d.opts.cacheDir,marker:live?(live.mode==='window'?live.marker:null):d.audioMarker(c.dir),dir:live?live.dir:c.dir};
        const current=()=>d.client===client && d.cur===c && d.gen===m.generation && d.state==='playing' &&
            !c.stopped && !d.switching && !d.streamWait && !d.headWait && audio.connId===h.id && audio.activeFile===h.file &&
            (!live || (d.live.session===live && live.confirmed && !live.opening));
        this.checking=true;
        try {
            h.source=await this.proof(h,current);
            if(h.source)this.note('skip-authorized');
            if(!h.source || !current()){this.note('not-authorized');return;}
            const currentIndex=d.queueIndex+(m.direction==='next'?1:-1);
            if(d.queue[d.queueIndex]!==c.id || d.queue[currentIndex]!==nextId)return;
            // Keep the acknowledged connection while the next item is prepared. No STOP, connect or sweep.
            h.metadataLease=audio.metadataLease;audio.metadataLease=null;
            this.transfer=h;audio.connId=null;audio.activeFile=null;audio.backgroundManager=null;audio.backgroundSource=null;
            if(live){d.live.detach(live);h.oldLive=live;}
            try {await d.play(nextId,c.rect,!!c.fill,0,d.lastQuality,null,null,d.queue,currentIndex,h);}
            finally {if(this.transfer===h && !h.awaitingLive)await this.cancel();}
        } finally {this.checking=false;}
    }
    open(h,a,file,current,screenResume){
        const channel=this.d.opts.mgaAudio;
        if(!channel)return this.openNow(h,a,file,current,screenResume);
        return channel.open({file,current,connect:false,confirm:allowed=>channel.confirmAudio(a,allowed)},
            allowed=>this.openNow(h,a,file,allowed,screenResume));
    }
    async openNow(h,a,file,current,screenResume){
        if(a.positioning)await a.finishSeek();
        const valid=()=>this.transfer===h && !h.cancelled &&
            (!h.foreground || (!this.viewHidden && h.viewEpoch===(this.viewEpoch||0))) && (!h.grant || (!h.grant.revoked && this.d.opts.nativeGrant===h.grant)) && (h.sourceRevision===undefined || this.revision===h.sourceRevision) && this.d.client===h.client && current();
        if(h.direction)this.note('skip-file-ready');
        if(h.choiceFocus){
            const s=h.choiceFocus,chosen=await this.selected(h.client,true);
            if(!valid() || this.d.opts.idleSession!==s || !s.foreground() || !chosen || chosen.revision!==this.revision ||
                    !(s.selection==='selected'?chosen.id:chosen.unavailable))throw Error('BMW выбрала другой источник звука');
        }
        if(!await this.beforeSkip(h,valid) || !await require('./idle_route').settled(h.grant) || !valid())throw Error('BMW выбрала другой источник или не подтвердила VDrive');
        const d=this.d,live=d.cur && d.cur.live && d.live.session;
        if(h.frontEpoch!==undefined && (!d.opts.frontWatch || d.opts.frontWatch.revision!==h.frontEpoch))
            throw Error('BMW сменила источник до переключения');
        const marker=live?live.marker:d.audioMarker(path.dirname(file));
        if(!live && d.cur && d.fullReady && d.head && file===path.join(d.cur.dir,'audio.head.m4a') &&
                require('./audio_identity').fileStamp(path.join(d.cur.dir,'audio.m4a'))){
            file=path.join(d.cur.dir,'audio.m4a');
            d.head=null;
        }
        if(!live && d.cur && d.head && file===path.join(d.cur.dir,'audio.head.m4a') && d.cur.latestHeadMs>d.head.ms)
            d.head.ms=d.cur.latestHeadMs;
        const lease=require('./audio_lease'),ident=require('./audio_identity');
        const sourceFile=file,clip=d.cur,sourceStamp=ident.fileStamp(sourceFile);
        const sameStamp=(x,y)=>x && y && x.dev===y.dev && x.ino===y.ino;
        const reusable=()=>clip && d.cur===clip && !clip.stopped && clip.gen===d.gen &&
            h.gen===d.gen && h.dir===clip.dir && sourceFile===path.join(clip.dir,'audio.m4a') &&
            d.fullReady && h.opened && h.opened.file===h.file &&
            sameStamp(ident.fileStamp(sourceFile),h.opened) &&
            sameStamp(ident.fileStamp(h.file),h.opened) && ident.engineHasFile(h.file,h.opened);
        // A buffered seek/resume of completed audio need not replace the
        // decoder file. BMW can acknowledge a new hardlink while retaining the
        // previous pin in PAUSE. Reuse that exact already-proved physical file.
        const reuseStoppedFile=!!(!live && d.fullReady && path.basename(file)==='audio.m4a' &&
            h.samePlayback && h.stoppedByUs && h.stopObserved && !h.direction && h.grant &&
            h.grant.lastPlayingFile===h.file && ident.inCache(file,d.opts.cacheDir) &&
            ident.inCache(h.file,d.opts.cacheDir) && sourceStamp && h.opened &&
            sourceStamp.dev===h.opened.dev && sourceStamp.ino===h.opened.ino && reusable());
        file=reuseStoppedFile?h.file:lease.pin(a.opts || {},file);
        const next=Object.assign({},h,{stoppedByUs:false,liveEnd:null,frontEpoch:undefined,file:file,
            opened:ident.fileStamp(file),marker,reuseStoppedFile});
        h.candidate=next;h.candidateAccepted=false;
        try{
            if(!h.pathReported && !validMarker(next.marker))throw Error('BMW не сможет подтвердить файл из прежнего кэша VDrive');
            // Finish identity checks before dispatch; cancellation still owns the unpublished pin.
            while(h.stateCheck)await h.stateCheck;
            if(!valid())throw Error('BMW не подтвердила прежний файл перед переключением');
        }catch(error){
            if(!reuseStoppedFile && !ident.engineHasFile(file,next.opened))lease.unpin(a.opts || {},file);
            if(h.candidate===next)h.candidate=null;
            throw error;
        }
        if(this.d.opts && this.d.opts.stoppedAudioHolder===h)this.d.opts.stoppedAudioHolder=null;
        if(h.grant && h.grant.borrowed)h.grant.pending=next;
        if(h.samePlayback && !h.stoppedByUs && h.gen===d.gen && h.sample){
            const t=h.sample.time;
            if(t && Number.isFinite(t.elapsed) && t.elapsed>=0 && Number.isFinite(t.total) && t.total>1){
                // The old AAC continues playing during source/FD verification. Freeze its
                // position at this RPC; time spent opening the new file belongs to the new decoder.
                h.replaceMs=(d.cur.audioOrigin||0)+Math.min(t.total-1,
                    t.elapsed+Math.max(0,Date.now()-h.sample.at));
            }
        }
        if(a.beforePlayFile && !await a.beforePlayFile(valid))throw Error('BMW выбрала другой источник звука');
        // Both pathnames must still name the proved inode after all async
        // gates. A deleted decoder FD alone cannot authorize opening a path
        // that the producer has replaced since the first observation.
        if(!valid() || reuseStoppedFile && !reusable())throw Error('BMW не подтвердила прежний файл перед переключением');
        if(h.direction)this.note('skip-play-file');
        const requestedAt=Date.now();
        h.request=h.mp.callMethod('playFile',{path:file,languageCode:7695972},5000);
        const reply=await h.request;
        h.candidateAccepted=!!(reply && reply.EntError==='OK');
        if(!valid() || !reply || reply.EntError!=='OK')throw Error('BMW не подтвердила переключение VDrive');
        Object.assign(next,{openAck:{file,at:Date.now()},allowStoppedOpen:true,sameInodeRestart:true});
        let resumeAttempts=0,retryAt=0;
        let first=null, firstAt=0, clock=null, clockAt=0, firstProof=null;
        // An indexed seek opens another closed AAC window on the retained route.
        // playFile may acknowledge before that file and its clock become visible.
        // Keep that transition buffering; a fast decoder still returns immediately.
        const seekWindow=!!(h.samePlayback && d.cur && h.seekItem===d.cur.id && d.cur.seekLease===h);
        const waitMs=seekWindow?15000:5000;
        const startedAt=Date.now(),until=startedAt+waitMs;
        const startup=h.startup={seek:seekWindow,phase:'file',waitMs,elapsedMs:0,state:null,time:null,
            reuseStoppedFile,sourceSameInode:!!(sourceStamp && h.opened && sourceStamp.dev===h.opened.dev && sourceStamp.ino===h.opened.ino)};
        while(valid() && Date.now()<until) {
            const read=async k=>unwrap(await h.mp.getValue(k,650),k);
            const [state,meta,paths,sample]=await Promise.all([read('playerState'),read('currentItemMetadata'),
                read('currentItemPath').catch(()=>null),read('currentItemTime').then(time=>({time,at:Date.now()}))]);
            const t=sample.time,readAt=sample.at;
            startup.elapsedMs=Date.now()-startedAt;
            startup.phase='file';
            startup.state=typeof state==='string'?state:null;
            startup.time=t && Number.isFinite(t.elapsed) && Number.isFinite(t.total)?{elapsed:t.elapsed,total:t.total}:null;
            // MP40 may acknowledge PLAY before the reopened decoder can consume it.
            // Recheck the file and grant before one delayed retry for the screen command.
            const retry=resumeAttempts===1 && screenResume && screenResume() &&
                state==='PLAYER_STATE_PAUSE' && readAt>=retryAt;
            if((!resumeAttempts || retry) && ['PLAYER_STATE_STOP','PLAYER_STATE_PAUSE'].includes(state) &&
                    require('./idle_route').sameFileSnapshot({rows:await rows(h),state,meta,folders:paths,time:t},next)){
                await require('./idle_route').resumePending(d.opts,next,retry?()=>valid() && screenResume():valid,h);
                resumeAttempts++;retryAt=Date.now()+750;first=null;firstAt=0;continue;
            }
            if(state==='PLAYER_STATE_PLAY' && t && Number.isFinite(t.elapsed) && t.elapsed>=0 &&
                    Number.isFinite(t.total) && t.total>1 && t.elapsed<=t.total && await identity(meta,next,state,paths) &&
                    (!h.grant || !h.grant.borrowed || await require('./audio_identity').activeFile(next,state,paths,meta))){
                startup.phase='clock';
                // The native clock and whole-second FRONT clock are independent.
                // Begin checking the new FRONT item as soon as its real FD is seen.
                const watch=d.opts && d.opts.frontWatch;
                if(!first && !firstProof && h.direction && h.source==='front:'+h.id && watch && watch.ready &&
                        d.opts.routeNotifications && h.grant && await require('./audio_identity').activeFile(next,state,paths,meta))
                    firstProof=this.proof(next,valid).catch(()=>false);
                // Repeated reads are one native sample. Measure progress from
                // when that sample first appeared, including coarse 2s clocks.
                if(first && (t.total!==first.total || t.elapsed<first.elapsed))first=null;
                if(first && t.elapsed>first.elapsed){
                    if(t.elapsed-first.elapsed<=readAt-firstAt+1000){clock=t;clockAt=readAt;break;}
                    // Do not let a frozen outlier become plausible just by waiting.
                    first=null;
                }
                if(!first){
                    first=reuseStoppedFile || t.elapsed<=Math.max(3000,readAt-requestedAt+1000)?t:null;
                    firstAt=readAt;
                }
            }else{first=null;firstAt=0;}
            await new Promise(resolve=>setTimeout(resolve,100));
        }
        let verified=false;
        if(clock){
            startup.phase='source';
            if(h.direction)this.note('skip-clock-moving');
            const untilDisplay=Date.now()+3500;
            do{
                if(!valid())break;
                verified=!!await (firstProof || this.proof(next,valid));
                firstProof=null;
                if(next.frontEpoch!==undefined && (this.routeRevision!==next.frontRevision || !d.opts.frontWatch.ready ||
                        d.opts.frontWatch.revision!==next.frontEpoch || this.revision!==next.sourceRevision))verified=false;
                if(verified || !h.source || h.source.indexOf('front:')!==0)break;
                await new Promise(resolve=>setTimeout(resolve,180));
            }while(Date.now()<untilDisplay);
        }
        startup.elapsedMs=Date.now()-startedAt;
        if(verified && valid())startup.phase='confirmed';
        if(!verified || !valid())throw Error('BMW не подтвердила начало выбранного ролика');
        a.cc=h.cc;a.mp=h.mp;a.connId=h.id;a.activeFile=file;a.opened=next.opened;a.requestedFile=file;a.requestedStamp=next.opened;a.grant=h.grant;a.fileRequested=true;
        a.firstOpenAck={file,at:Date.now(),previous:{file:h.file,opened:h.opened,marker:h.marker}};
        a.activeMarker=a.requestedMarker=next.marker;
        if(a.grant){
            a.grant.lastPlayingFile=file;
            if(a.grant.borrowed){const session=h.foreground?d.opts.idleSession:a.grant.last.session;
                if(session){session.confirmed=true;session.spent=true;}
                require('./idle_route').committed(a.grant,{id:h.id,file,opened:next.opened,marker:next.marker,mp:a.mp,cc:a.cc,total:clock.total,session},h);}
        }
        if(file!==h.file)require('./audio_lease').unpin(a.opts || {},h.file);
        a.backgroundManager=h.foreground?null:this;a.backgroundSource=h.foreground?null:h.source;a.frontRevision=next.frontRevision;a.nativeForward=h.nativeForward;a.metadataLease=h.metadataLease;
        this.note('new-file-playing');
        d.backgroundClock={gen:d.gen,time:clock.elapsed,total:clock.total,at:clockAt};
        this.transfer=null;
        if(h.oldLive)await this.d.live.finish(h.oldLive);
    }
    handle(a){
        const d=this.d,l=d.cur && d.cur.live && d.live.session;
        const playingLive=l && a===l.audio;
        return {cc:a.cc,mp:a.mp,id:a.connId,gen:d.gen,grant:a.grant,file:a.activeFile,opened:a.opened,nativeForward:a.nativeForward,client:d.client,source:a.backgroundSource,frontRevision:a.frontRevision,
            cacheDir:d.opts && d.opts.cacheDir,marker:playingLive?a.activeMarker:a.activeMarker || (a.activeFile && d.audioMarker(path.dirname(a.activeFile)))};
    }
    async authorize(a){
        const h=this.handle(a),current=()=>a.connId===h.id && a.activeFile===h.file && this.d.client===h.client;
        if(!await this.proof(h,current,true) || !await require('./idle_route').settled(h.grant) || !current())
            throw Error('BMW не подтвердила активный источник VDrive');
    }
    async releaseManaged(a){
        const h=this.handle(a);
        if(h.id===null || !h.file)return;
        h.metadataLease=a.metadataLease;
        const retire=require('./audio_retirement');
        const opts=this.d.opts || {};
        retire.remember(opts,h);
        await retire.guarded(h,()=>a.connId===h.id && a.activeFile===h.file);
        await retire.settle(opts,h);
    }
    cancel(keep){
        const h=this.transfer;
        if(!h || h===keep)return Promise.resolve();
        if(this.d.opts && this.d.opts.stoppedAudioHolder===h)this.d.opts.stoppedAudioHolder=null;
        this.transfer=null;h.cancelled=true;
        return (async()=>{
            if(h.request)await Promise.resolve(h.request).catch(()=>{});
            try {
                const retire=require('./audio_retirement');
                const opts=this.d.opts || {};
                if(opts.retireNativeAudio)await require('./audio_lease').close(opts,h);
                else {
                    retire.remember(opts,h);
                    await retire.guarded(h,()=>h.cancelled);
                    await retire.settle(opts,h);
                }
            } catch(e){this.d.log('background connection cleanup: '+e.message);}
            if(h.oldLive)await this.d.live.finish(h.oldLive);
        })();
    }
}
module.exports={BackgroundButtons,provesFile};
