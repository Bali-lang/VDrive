'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
const Channel=require('./mga_audio').AudioChannel,ident=require('./audio_identity');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const unwrap=(v,k)=>v&&v[k]!==undefined?v[k]:v;
const disconnected=r=>[4,'CS_DISCONNECTED'].indexOf(r.connectionState)>=0;
function install(d,options){
    options=options||{};
    const channel=options.channel||new Channel(Object.assign({app:'vdrive',python:options.python},options));
    d.opts.mgaAudio=channel;d.pausedBy=null;d.resumeCtx=null;
    Object.defineProperty(d,'audioEpoch',{get:()=>channel.epoch});
    function audio(){return d.cur&&d.cur.live&&d.live.session?d.live.session.audio:d.audio;}
    function handle(){const h=d.backgroundButtons.transfer;return h&&!h.cancelled?h:d.backgroundButtons.handle(audio());}
    async function snapshot(){
        await d.audio.init();const a=audio(),cc=a.cc||d.audio.cc,mp=a.mp||d.audio.mp;
        const values=await Promise.all(['listOfMainConnections','playerState','currentItemPath','currentItemMetadata'].map((k,i)=>
            (i===0?cc:mp).getValue(k,800).then(v=>unwrap(v,k))));
        if(!Array.isArray(values[0])||!Array.isArray(values[2]))throw Error('BMW не подтвердила состояние аудиоканала');
        return {rows:values[0],state:values[1],paths:values[2],meta:values[3]};
    }
    async function owns(){
        const h=handle(),g=h&&h.grant;
        if(!h||!h.file||!g||g.revoked||d.opts.nativeGrant!==g)return false;
        const s=await snapshot();
        return s.rows.some(r=>r.mainConnectionID===h.id&&r.sourceID===1046&&r.sinkID===1024&&!disconnected(r))&&
            !ident.conflictsPath(s.paths,[h])&&(ident.exactPath(s.paths,h.file)||ident.provesFile(s.meta,h))&&ident.engineHasFile(h.file,h.opened);
    }
    function remember(reason){
        const c=d.cur;if(!c)return null;
        const target=d.restart&&Number.isFinite(d.restart.ms)?d.restart.ms:d.stoppedAt==null?d.elapsed:d.stoppedAt;
        const ctx={id:c.id,rect:c.rect,fill:c.fill,quality:d.lastQuality,queue:d.queue.slice(),index:d.queueIndex,
            ms:Math.max(0,Number(target)||0),height:c.height,durationMs:c.durationMs||d.total,live:!!c.live,reason,epoch:channel.epoch};
        d.resumeCtx=ctx;d.pausedBy=reason;return ctx;
    }
    async function confirm(a,current){
        const end=Date.now()+3500;
        while(current()&&Date.now()<end){
            const h=d.backgroundButtons.handle(a),s=await snapshot();if(!current())return null;
            if(h.grant&&!h.grant.revoked&&d.opts.nativeGrant===h.grant&&h.file&&h.opened&&
                s.rows.some(r=>r.mainConnectionID===h.id&&r.sourceID===1046&&r.sinkID===1024&&!disconnected(r))&&
                !ident.conflictsPath(s.paths,[h])&&ident.exactPath(s.paths,h.file)&&ident.engineHasFile(h.file,h.opened)){
                h.grant.lastPlayingFile=h.file;return h;
            }
            await sleep(50);
        }
        return null;
    }
    channel.bind({snapshot,owns,confirm,
        adoptable:async (s,current)=>{
            if(await owns())return true;
            const rows=s.rows.filter(r=>r.sourceID===1046&&!disconnected(r));
            if(rows.length!==1)return false;
            // Read-only admission. idle_route.open repeats its original native
            // file/FD/focus proof before borrowing this idle transport.
            const focus=d.opts.idleSession,id=rows[0].mainConnectionID;
            if(['PLAYER_STATE_STOP','PLAYER_STATE_PAUSE'].includes(s.state) && s.paths.length===1 && focus && focus.primary && focus.primary() && focus.foreground()){
                const mp=audio().mp||d.audio.mp;
                const time=unwrap(await mp.getValue('currentItemTime',800),'currentItemTime');
                if(current() && require('./idle_route').completedPin(d.opts,Object.assign({},s,{folders:s.paths,time}),id))return true;
            }
            return require('./audio_idle').probe(async()=>{
                const state=await snapshot(),a=audio(),mp=a.mp||d.audio.mp;
                state.time=unwrap(await mp.getValue('currentItemTime',800),'currentItemTime');return state;
            },current,rows[0].mainConnectionID);
        },
        lost:reason=>{
            if(d.diagnostics)d.diagnostics.note('stage',{text:'audio owner lost: '+reason});
            remember('lost_owner');
            if(d.localAudioYield)d.localAudioYield(reason);
        },
        release:async request=>{
            remember('handoff');
            await Promise.all(Array.from(channel.jobs).map(p=>p.catch(()=>{})));await channel.drain();
            if(d.cur&&d.cur.live)await d.live.pause(true);
            else if(d.state==='playing'&&!(request&&request.opening))await d.pause();
            else {d.paused=true;d.toYtdec('pause');d.state='paused';d.savePos(true);}
            const h=d.backgroundButtons.transfer;
            if(h){
                await require('./audio_lease').close(d.opts,Object.assign({},h));
                if(d.backgroundButtons.transfer===h)d.backgroundButtons.transfer=null;
            }
            await d.audio.release();
            d.restart=null;d.streamWait=null;d.switching=false;d.paused=true;d.setState(d.cur?'paused':'idle');
        },
        released:()=>{d.pausedBy='handoff';const g=d.opts.nativeGrant;if(g)g.revoked=true;},
        rollback:async()=>{
            const previous=channel.receipt,expected=audio().connId;
            await audio().release();
            const end=Date.now()+10000;
            while(expected!==null&&Date.now()<end){
                const s=await snapshot();
                if(!s.rows.some(r=>r.mainConnectionID===expected&&!disconnected(r)))break;
                await sleep(50);
            }
            const s=await snapshot();
            if(expected!==null&&s.rows.some(r=>r.mainConnectionID===expected&&!disconnected(r)))throw Error('Unconfirmed rollback');
            if(d.opts.nativeGrant)d.opts.nativeGrant.revoked=true;
            if(previous)await channel.clear(previous.owner);
        }
    });
    channel.confirmAudio=confirm;
    const play=d.play.bind(d);
    d.play=function(){
        const args=Array.prototype.slice.call(arguments),explicit=args[10]===true||channel.explicit();
        const before=d.gen;
        if(args[6] && args[6].screenResume)channel.userIntent(args[6].seekRestart.current,true);
        else if(explicit)channel.userIntent(()=>d.gen===before||d.cur&&d.cur.id===args[0]);
        else if(channel.receipt&&!channel.suspended&&d.opts.nativeGrant&&!d.opts.nativeGrant.revoked)
            channel.userIntent(()=>!channel.suspended,true);
        d.pausedBy=null;d.resumeCtx=null;
        return play.apply(d,args);
    };
    const resume=d.resume.bind(d);
    d.resume=async function(){
        const c=d.cur,gen=d.gen,epoch=channel.epoch;
        if(!d.pausedBy&&d.state==='paused'&&!await owns()){
            if(c!==d.cur||gen!==d.gen||epoch!==channel.epoch)return;
            channel.lost('resume ownership changed');
        }
        if(d.pausedBy&&d.resumeCtx){
            const ctx=d.resumeCtx;channel.userIntent();
            return d.play(ctx.id,ctx.rect,ctx.fill,ctx.live?0:ctx.ms,ctx.quality,null,
                ctx.live?null:{ms:ctx.ms,paused:false,height:ctx.height,durationMs:ctx.durationMs,restore:true},ctx.queue,ctx.index,null,true);
        }
        channel.userIntent(()=>d.gen===gen);return resume();
    };
    const line=d.onLine.bind(d);
    d.onLine=function(text){
        let m;try{m=JSON.parse(text);}catch(e){return line(text);}
        if(['play','resume','toggle','next','previous','seek'].indexOf(m.cmd)>=0)channel.userIntent();
        if(['pause','stop'].indexOf(m.cmd)>=0)channel.intent=null;
        return line(text);
    };
    const start=d.start.bind(d);
    d.start=async()=>{await channel.start();return start();};
    const stop=d.stop.bind(d);
    d.stop=function(reason,transfer){return Promise.resolve(stop(reason,transfer)).then(value=>{channel.reconcile().catch(()=>{});return value;});};
    let checking=false;
    const timer=setInterval(()=>{
        if(checking||channel.closed||channel.releasing||!channel.receipt||channel.jobs.size||d.switching||d.restart)return;
        const receipt=channel.receipt,epoch=channel.epoch,gen=d.gen,before=handle();
        checking=true;snapshot().then(s=>{
            if(channel.releasing||channel.jobs.size||channel.receipt!==receipt||channel.epoch!==epoch||
                d.gen!==gen||d.switching||d.restart)return;
            const h=handle(),old=receipt;
            if(h.file!==before.file||h.grant!==before.grant||h.id!==before.id)return;
            if(!s.rows.some(r=>r.mainConnectionID===old.id&&!disconnected(r))||
                h.grant&&h.grant.revoked||s.paths.length&&ident.conflictsPath(s.paths,[h,old]))channel.lost('native owner changed');
        }).catch(()=>{}).then(()=>{checking=false;});
    },250);
    if(timer.unref)timer.unref();
    const close=d.close.bind(d);d.close=async()=>{clearInterval(timer);await close();await channel.reconcile().catch(()=>{});await channel.close();};
    return channel;
}
module.exports={install};
