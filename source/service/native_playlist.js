'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// RideTube 0.5.9's cluster/HUD list, using VDrive's existing VK queue.
const ID=/^[A-Za-z0-9_-]{11}$/;
const crypto=require('crypto'),ident=require('./audio_identity');
const unwrap=(v,k)=>v && Object.prototype.hasOwnProperty.call(v,k)?v[k]:v;
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const text=s=>typeof s==='string'?s.replace(/[\u0000-\u001f\u007f]+/g,' ').trim().slice(0,200):'';
function supported(desc){
    return !!(desc && desc.methods && desc.methods.createPlaylist && desc.methods.setCombiListMode);
}
function selectionSupported(desc){
    const f=desc && desc.fields,id=f && f.currentItemId,pos=f && f.currentItemPosition;
    return !!(id && id.getter && id.event && id.schema && id.schema.t==='ByteBuffer' &&
        pos && pos.getter && pos.event && pos.schema && pos.schema.t==='Struct' &&
        ['position','totalNumber'].every(n=>(pos.schema.e || []).some(x=>x.n===n && x.t==='UInt32')));
}
function itemId(value){
    const v=unwrap(value,'currentItemId');
    return Buffer.isBuffer(v) && v.length===11 && ID.test(v.toString('latin1'))?v.toString('latin1'):null;
}
function position(value){
    const v=unwrap(value,'currentItemPosition');
    return v && Number.isInteger(v.position) && v.position>=0 && Number.isInteger(v.totalNumber) &&
        v.totalNumber>0?{position:v.position,totalNumber:v.totalNumber}:null;
}
function entries(d){
    const c=d.cur;
    if(!c || !ID.test(c.id))return [];
    const library=typeof d.library==='function'?d.library():{};
    const queue=Array.isArray(d.queue)?d.queue:[];
    const at=queue[d.queueIndex]===c.id?d.queueIndex:queue.indexOf(c.id);
    const ids=[c.id].concat(at>=0?queue.slice(at+1,at+6):[]).filter(id=>typeof id==='string' && ID.test(id));
    return ids.map((id,pos)=>{
        const item=library && library[id] || {};
        const title=text(pos===0 && c.title) || text(item.title);
        return {pos,id:Buffer.from(id,'ascii'),metadata:[
            {key:'TITLE',value:{stringValue:title && title!==id?title:(pos===0 && c.live?'Трансляция':'Видео')}},
            {key:'ARTIST',value:{stringValue:text(item.channel)}}
        ]};
    });
}
class NativePlaylist {
    constructor(d){this.d=d;this.players=new WeakMap();this.pending=null;this.diagnosticSequence=0;}
    trace(step,data,code){try{if(this.d.diagnostics)this.d.diagnostics.hud(step,
        Object.assign({attempt:this.pending && this.pending.diagnosticID},data || {}),code);}catch(e){}}
    player(mp){
        let state=this.players.get(mp);
        if(!state){state={disabled:false,mode:false,key:null};this.players.set(mp,state);}
        return state;
    }
    async attach(a,desc){
        const s=this.player(a.mp);
        if(s.attached || !selectionSupported(desc))return;
        if(!s.readWrapped){
            const owner=this,read=a.mp.getValue;
            try{
                a.mp.getValue=function(){
                    const key=arguments[0];
                    return Promise.resolve(read.apply(this,arguments)).then(v=>owner.filter(a.mp,key,v));
                };
                s.readWrapped=true;
            }catch(e){this.trace('metadata-filter-unavailable',{},'H_PLAYLIST');this.d.log('cluster selection: metadata normalization unavailable');}
        }
        s.attached=true;
        for(const k of ['currentItemId','currentItemPosition']){
            try{await a.mp.subscribe({name:k,onReceive:v=>this.notice(a.mp,k,v)});}
            catch(e){s.attached=false;this.trace('subscription-unavailable',{field:k},'H_SUBSCRIBE');this.d.log('cluster selection: subscription unavailable');return;}
        }
    }
    filter(mp,key,value){
        if(key!=='currentItemMetadata')return value;
        const s=this.players.get(mp),rows=unwrap(value,key);
        if(!s || !Array.isArray(rows))return value;
        const now=Date.now(),tokens=[];
        for(const c of [s.receipt,s.publishing].concat(s.retired || []).filter(Boolean))
            if(!c.retiredAt || now-c.retiredAt<30000)for(const row of c.rows)tokens.push(row.native);
        const out=rows.filter(row=>!(row && [16,'FILE_NAME'].includes(row.key) && row.value &&
            tokens.includes(row.value.stringValue)));
        // A selected virtual playlist ID names a queue row, not a media file.
        // All physical filename/marker/FD and route checks remain in place.
        return value && value[key]!==undefined?Object.assign({},value,{[key]:out}):out;
    }
    alive(c){
        const d=this.d,a=c && c.audio,b=d.backgroundButtons;
        return !!(c && !c.state.writing && !c.state.disabled && c.state.receipt===c &&
            d.cur===c.cur && d.gen===c.gen && !c.cur.stopped && a.grant===c.grant &&
            d.opts.nativeGrant===c.grant && c.grant && c.grant.seen && !c.grant.revoked &&
            a.activeFile && a.opened && a.firstOpenAck && a.firstOpenAck.at>=c.at &&
            (d.opts.routeRevision || 0)===c.routeRevision && (!b || b.revision===c.sourceRevision));
    }
    notice(mp,k,v){
        const s=this.players.get(mp),c=s && s.receipt;
        this.trace('event',{field:k,type:Buffer.isBuffer(unwrap(v,k))?'Buffer':Array.isArray(unwrap(v,k))?'Array':typeof unwrap(v,k),
            bytes:Buffer.isBuffer(unwrap(v,k))?unwrap(v,k).length:null,alive:this.alive(c),attached:!!(s && s.attached)});
        if(!this.alive(c) || !s.attached){this.trace('skip-context');return;}
        // A return to the current row (or an unknown ID) also cancels an
        // in-flight choice. Never commit a row observed before a newer event.
        s.selectionEpoch=(s.selectionEpoch || 0)+1;
        const id=k==='currentItemId'?itemId(v):null,p=k==='currentItemPosition'?position(v):null;
        const row=id?c.rows.find(x=>x.native===id):p && s.positionBase!==undefined &&
            p.totalNumber===c.rows.length?c.rows[p.position-s.positionBase]:null;
        this.trace('mapped',{field:k,row:row?row.pos:null,position:p && p.position,total:p && p.totalNumber,
            base:s.positionBase===undefined?null:s.positionBase,published:c.rows.length,epoch:s.selectionEpoch,pending:!!this.pending});
        if(row && row.pos>0)this.probe(c,true);
        else this.trace('unresolved-event',{epoch:s.selectionEpoch,pending:!!this.pending,row:row?row.pos:null});
    }
    notePlaying(a){
        const s=this.players.get(a && a.mp),c=s && s.receipt;
        if(!s || !s.attached || s.calibrating || !this.alive(c) ||
                s.positionBase!==undefined && c.baselineForFile===a.activeFile &&
                c.baselineOpened===a.opened && c.baselineAck===a.firstOpenAck ||
                a.grant.lastPlayingFile!==a.activeFile)return;
        s.calibrating=true;
        const file=a.activeFile,opened=a.opened,ack=a.firstOpenAck;
        Promise.all(['currentItemId','currentItemPosition','playerState'].map(k=>
            a.mp.getValue(k,650).then(v=>unwrap(v,k)))).then(v=>{
            if(!this.alive(c) || a.activeFile!==file || a.opened!==opened || a.firstOpenAck!==ack ||
                    v[2]!=='PLAYER_STATE_PLAY' || !ident.engineHasFile(file,opened))return;
            const id=itemId(v[0]),p=position(v[1]);
            const known=id===c.rows[0].native || Buffer.isBuffer(v[0]) &&
                [file,'file://'+file].some(name=>v[0].equals(Buffer.from(name,'utf8')));
            if(!known || !p || p.totalNumber!==c.rows.length){this.trace('calibration-unavailable',{known:!!known,total:p && p.totalNumber,published:c.rows.length});return;}
            if(p.position===0)s.positionBase=0;
            else if(p.position===1)s.positionBase=1;
            if(s.positionBase!==undefined && p.position===s.positionBase && Buffer.isBuffer(v[0]) && v[0].length){
                c.baselineId=v[0].toString('hex');c.baselineForFile=file;
                c.baselineOpened=opened;c.baselineAck=ack;
                this.trace('calibrated',{base:s.positionBase});
            }
        }).catch(()=>{}).then(()=>{s.calibrating=false;});
    }
    pendingFor(cur,gen){
        const p=this.pending;
        return p && !p.accepted && p.cur===cur && p.gen===gen?p.done:null;
    }
    probe(c,selection){
        if(!this.alive(c)){this.trace('probe-context');return;}
        if(this.pending){this.pending.again=c;if(selection)this.pending.selection=true;this.trace('retry-queued');return;}
        const d=this.d,request={cur:c.cur,gen:c.gen,selection:!!selection,diagnosticID:++this.diagnosticSequence};
        this.pending=request;
        this.trace('begin',{attempt:request.diagnosticID,selection:!!selection});
        request.done=(async()=>{
            do{
                request.again=null;
                await wait(35);
                await this.choose(c,request);
            }while(request.again===c && !request.accepted && this.alive(c));
        })().catch(e=>{
            this.trace('getter-error',{error:this.d.diagnostics?this.d.diagnostics.clean(e && e.message || e):'read failed'},'H_READ');
            d.log('cluster selection: cancelled');
        }).then(()=>{
            this.trace('complete',{attempt:request.diagnosticID,accepted:!!request.accepted,retry:!!request.again});
            if(this.pending===request)this.pending=null;
            if(request.again && request.again!==c && this.alive(request.again))this.probe(request.again);
        });
    }
    async chosen(c){
        const read=async k=>unwrap(await c.audio.mp.getValue(k,650),k);
        const values=await Promise.all([read('currentItemId'),read('currentItemPosition')]);
        const id=itemId(values[0]),p=position(values[1]),byId=id && c.rows.find(x=>x.native===id);
        const byPos=p && c.state.positionBase!==undefined && p.totalNumber===c.rows.length &&
            c.rows[p.position-c.state.positionBase];
        this.trace('readback',{idRecognized:!!byId,idRow:byId?byId.pos:null,position:p && p.position,
            total:p && p.totalNumber,base:c.state.positionBase===undefined?null:c.state.positionBase,published:c.rows.length});
        if(byId && byId.pos>0)return byId;
        // Some firmware keeps the old ID until it has opened the selected item.
        // Confirm the selected position with another getter below, not a highlight.
        const bound=c.baselineForFile===c.audio.activeFile && c.baselineOpened===c.audio.opened &&
            c.baselineAck===c.audio.firstOpenAck && this.alive(c);
        const sameFileId=bound && Buffer.isBuffer(values[0]) && values[0].length && values[0].toString('hex')===c.baselineId;
        if(bound && byPos && byPos.pos>0 && (byId && byId.pos===0 || sameFileId))return byPos;
        return null;
    }
    async sourceAllowed(c,current){
        const d=this.d,b=d.backgroundButtons,client=d.client,watch=d.opts.frontWatch,epoch=watch && watch.revision;
        const intact=()=>current() && d.client===client && (!watch || watch.revision===epoch);
        const selected=b && typeof b.selected==='function'?await b.selected(client,true).catch(()=>null):null;
        if(!intact() || selected && (selected.foreign || selected.revision!==c.sourceRevision))return false;
        // Exact list tokens plus a physical file prove a native user choice,
        // even on firmware without MediaSource. Fresh contrary evidence wins.
        const front=d.opts.frontProxy && await d.opts.frontProxy;
        if(!intact())return false;
        if(front){
            try{
                if(await front.isAvailable()){
                    const values=await Promise.all(['menu','playerMetadata','trackProgress'].map(k=>
                        front.getValue(k,650).then(v=>unwrap(v,k)).catch(()=>null)));
                    if(!intact() || values.some((v,i)=>v && [0,'FRONT'].includes(v.sink) &&
                            /^(?:-?[1-9][0-9]*)$/.test(String(i===0?v.selectedEntryId:v.menuEntry))))return false;
                }
            }catch(e){/* Optional source display; never overrides an explicit foreign answer. */}
        }
        return intact();
    }
    async choose(c,request){
        const d=this.d,a=c.audio,b=d.backgroundButtons;
        const file=a.activeFile,opened=a.opened,ack=a.firstOpenAck,initialChoice=d.itemChoice,epoch=c.state.selectionEpoch || 0;
        const client=d.client,watch=d.opts.frontWatch,frontEpoch=watch && watch.revision;
        const current=()=>this.pending===request && this.alive(c) && a.activeFile===file && a.opened===opened &&
            a.firstOpenAck===ack && d.itemChoice===initialChoice && (c.state.selectionEpoch || 0)===epoch &&
            d.client===client && d.opts.frontWatch===watch && (!watch || watch.revision===frontEpoch) &&
            !(b && (b.transfer || b.checking)) && !d.switching;
        const reject=reason=>{this.trace(reason,{epoch,actualEpoch:c.state.selectionEpoch || 0,gen:c.gen,currentGen:d.gen,
            pending:this.pending===request,alive:this.alive(c),fileSame:a.activeFile===file,
            sourceBusy:!!(b && (b.transfer || b.checking)),switching:!!d.switching},
            request.selection?((c.state.selectionEpoch || 0)!==epoch?'H_EPOCH':reason==='skip-source'?'H_SOURCE':
                /held|physical/.test(reason)?'H_FILE':/first-null/.test(reason)?'H_UNMAPPED':/row-differs/.test(reason)?'H_CHANGED':'H_CONTEXT'):null);};
        if(!current()){reject('skip-context');return;}
        const first=await this.chosen(c);
        if(!first || !current()){reject(first?'skip-epoch':'skip-first-null');return;}
        await wait(100);
        const row=await this.chosen(c);
        if(!current() || row!==first || d.queue[c.queueIndex+row.pos]!==row.id){reject('skip-row-differs');return;}
        const h=Object.assign(b.handle(a),{samePlayback:true,routeRevision:c.routeRevision});
        if(!await require('./idle_route').heldPlayback(d.opts,h,current) || !current()){reject('skip-held');return;}
        if(!await this.sourceAllowed(c,current) || !current()){reject('skip-source');return;}
        // Source getters may wait for the GUI. A decoder can change during
        // that wait without a timely notification; prove the physical file last.
        if(!await require('./idle_route').heldPlayback(d.opts,h,current) || !current()){reject('skip-physical');return;}
        // The chosen item is an explicit native user action. Use the ordinary
        // close/open path: a stopped old decoder is not a new playing file.
        const choice={native:true};d.itemChoice=choice;
        d.log('cluster selection: play queued item');
        request.accepted=true;
        this.trace('play',{row:row.pos,queueIndex:c.queueIndex+row.pos,sameVideo:row.id===c.cur.id},row.id===c.cur.id?'H_SAME':null);
        this.handoff={id:row.id,old:c.cur,at:Date.now()};
        await d.play(row.id,c.cur.rect,!!c.cur.fill,0,d.lastQuality,null,null,
            d.queue.slice(),c.queueIndex+row.pos,null,false);
        this.trace('play-result',{attempt:request.diagnosticID,state:d.state,selectedMatches:!!(d.cur && d.cur.id===row.id)});
    }
    defer(a,kind,value,replay){
        const s=this.players.get(a && a.mp),c=s && s.receipt;
        if(!s || !s.attached || !this.alive(c))return false;
        if(kind==='error' && !/ITEM_UNPLAYABLE|PLAYLIST_EMPTY/.test(JSON.stringify(value)))return false;
        const file=a.activeFile,opened=a.opened,ack=a.firstOpenAck;
        this.trace('defer',{kind,event:kind==='error'?String(value && value.event || '').slice(0,60):'STOP'});
        this.probe(c);
        const t=setTimeout(async()=>{
            const pending=this.pendingFor(c.cur,c.gen);
            if(pending)await pending;
            const epoch=s.selectionEpoch || 0;
            const intact=()=>this.alive(c) && a.activeFile===file && a.opened===opened &&
                a.firstOpenAck===ack && (s.selectionEpoch || 0)===epoch && !this.pendingFor(c.cur,c.gen);
            if(!intact())return;
            if(kind==='stop'){
                try{if(unwrap(await a.mp.getValue('playerState',650),'playerState')!=='PLAYER_STATE_STOP')return;}
                catch(e){return;}
            }
            if(kind==='error' && c.nativeHandoff && Date.now()-ack.at>=0 && Date.now()-ack.at<4000 &&
                    await this.movingFile(c,intact))return;
            if(!intact())return;
            const attempt=++this.diagnosticSequence;
            this.trace('fallback-event',{kind,attempt},'H_FALLBACK');
            try{const result=replay();Promise.resolve(result).then(()=>this.trace('fallback-result',{kind,attempt,state:this.d.state}),
                ()=>this.trace('fallback-result',{kind,attempt,rejected:true}));}catch(e){this.trace('fallback-result',{kind,attempt,rejected:true});throw e;}
        },180);
        if(t.unref)t.unref();
        return true;
    }
    async movingFile(c,current){
        const a=c.audio,idle=require('./idle_route');
        const h={mp:a.mp,cc:a.cc,id:a.connId,file:a.activeFile,opened:a.opened,marker:a.activeMarker};
        try{
            const first=await idle.snapshot(h);
            if(!current() || first.state!=='PLAYER_STATE_PLAY' || !idle.sameFileSnapshot(first,h) ||
                    !first.time || first.time.total<=1 || !Number.isFinite(first.time.elapsed))return false;
            const until=Date.now()+2200;
            while(current() && Date.now()<until){
                await wait(160);
                const last=await idle.snapshot(h);
                if(!current() || last.state!=='PLAYER_STATE_PLAY' || !idle.sameFileSnapshot(last,h) || !last.time ||
                        last.time.total!==first.time.total || last.time.elapsed<first.time.elapsed)return false;
                if(last.time.elapsed>first.time.elapsed && last.time.elapsed-first.time.elapsed<=last.clockAt-first.clockAt+700){
                    if(!await this.sourceAllowed(c,current) || !current())return false;
                    const final=await idle.snapshot(h);
                    return current() && final.state==='PLAYER_STATE_PLAY' && idle.sameFileSnapshot(final,h);
                }
            }
            return false;
        }catch(e){return false;}
    }
    async beforeFile(a,current){
        const d=this.d,mp=a.mp,c=d.cur,gen=d.gen;
        if(!mp || a.playlistSupported!==true || !c)return current();
        const state=this.player(mp);
        if(state.disabled)return current();
        const b=d.backgroundButtons,revision=b && b.revision,front=d.opts.frontWatch,frontEpoch=front && front.revision;
        const intact=()=>current() && d.cur===c && d.gen===gen && !c.stopped &&
            (!b || b.revision===revision) && (!front || front.revision===frontEpoch);
        const qi=d.queue[d.queueIndex]===c.id?d.queueIndex:d.queue.indexOf(c.id);
        const list=entries(d),key=JSON.stringify([qi,list]);
        if(!intact())return false;
        if(!list.length)return true;
        if(state.key===key && state.mode && state.grant===a.opts.nativeGrant){
            if(state.receipt)state.receipt=Object.assign({},state.receipt,{audio:a,cur:c,gen,at:Date.now(),
                baselineId:null,baselineForFile:null,baselineOpened:null,baselineAck:null,nativeHandoff:false,
                sourceRevision:revision,routeRevision:d.opts.routeRevision || 0});
            return true;
        }
        const ok=r=>r && r.EntError==='OK';
        // Opaque per-publication IDs prevent old/native playlist notifications
        // from selecting an item in a newer queue. They never become filenames.
        const rows=list.map(x=>({id:x.id.toString('ascii'),pos:x.pos,
            native:crypto.randomBytes(8).toString('base64').replace(/\+/g,'-').replace(/\//g,'_').slice(0,11)}));
        const nativeList=list.map((x,i)=>Object.assign({},x,{id:Buffer.from(rows[i].native,'ascii')}));
        const receipt={state,audio:a,cur:c,gen,grant:a.opts.nativeGrant,routeRevision:d.opts.routeRevision || 0,
            sourceRevision:revision,rows,queueIndex:qi,at:Date.now()};
        if(this.handoff && !this.handoff.bound && this.handoff.id===c.id && this.handoff.old!==c &&
                Date.now()-this.handoff.at<15000){receipt.nativeHandoff=true;this.handoff.bound=c;}
        state.writing=true;state.publishing=receipt;
        try{
            // createPlaylist can STOP the native decoder. Never call this in
            // response to a metadata/queue update while the current file plays.
            const result=await mp.callMethod('createPlaylist',{newPlaylist:nativeList},3000);
            if(!intact())return false;
            if(!ok(result))throw new Error(result && result.EntError || 'no reply');
            if(!state.mode){
                const mode=await mp.callMethod('setCombiListMode',{combiListMode:'COMPLETE_PLAYLIST'},3000);
                if(!intact())return false;
                if(!ok(mode))throw new Error(mode && mode.EntError || 'no reply');
                state.mode=true;
            }
            state.key=key;
            state.grant=a.opts.nativeGrant;
            if(state.receipt){
                state.receipt.retiredAt=Date.now();
                state.retired=(state.retired || []).filter(x=>Date.now()-x.retiredAt<30000).slice(-6).concat(state.receipt);
            }
            state.receipt=receipt;
        }catch(e){
            // Optional on older firmware. Never log titles, IDs or RPC payloads.
            state.disabled=true;
            const reason=e && /^[A-Z_]{1,40}$/.test(e.message)?e.message:'unsupported';
            this.trace('playlist-disabled',{reason},'H_PLAYLIST');
            d.log('cluster list: disabled ('+reason+')');
        }finally{
            state.writing=false;state.publishing=null;
        }
        return intact();
    }
}
module.exports={NativePlaylist,supported,selectionSupported,itemId,position,entries};
