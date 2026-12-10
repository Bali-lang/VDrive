'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// VK HLS supplies the segments. MP40 opens completed, tagged AAC windows.
const fs = require('fs'), path = require('path'), readline = require('readline');
const Audio = require('./player_core').Audio;
const FRAME = '/dev/shm/mgu-video-vkvideo0';

function bounded(work, ms, message) {
    return new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(new Error(message)),ms);
        Promise.resolve(work).then(value=>{clearTimeout(timer);resolve(value);},e=>{clearTimeout(timer);reject(e);});
    });
}

class LivePlayer {
    constructor(d, options) {
        this.d = d;
        this.options = options;
        this.session = null;
    }

    start(item, height, transfer) {
        const d=this.d, dir=fs.mkdtempSync(path.join(d.opts.cacheDir,'live-'));
        const s={dir:dir, active:true, windows:[], mode:'waiting', end:0, part:-1,
            epoch:d.audioEpoch, revision:0, pending:Promise.resolve(), clockAt:0, ms:0, buffered:false, workerEnded:false};
        s.marker='VK-Ride-'+require('crypto').randomBytes(16).toString('hex');
        s.transfer=transfer;
        this.session=s;
        try {
            d.chownFetch(dir); fs.chmodSync(dir,0o755);
            s.cursor=fs.openSync(path.join(dir,'playback-window'),'wx',0o644);
            fs.writeSync(s.cursor,Buffer.from('0000000000'),0,10,0);
            s.audio=new Audio(d.opts,{});
            s.audio.markerForFile=file=>path.dirname(path.dirname(file))===s.dir &&
                /^w(?:0|[1-9][0-9]*)$/.test(path.basename(path.dirname(file))) && path.basename(file)==='audio.m4a' ?
                s.marker : null;
            const child=d.spawnFetchUid([this.options.python,'-I',path.join(__dirname,'vk_live_fetch.py')],
                [this.options.config,item.vk_id,d.cur && d.cur.autoQuality ? 'auto' : String(height),dir,s.marker,'--playback-cursor']);
            s.child=child;
            s.exit=new Promise(resolve=>child.once('close',resolve));
            let why='';
            child.stderr.on('data',b=>{if(why.length<240) why+=String(b);});
            child.on('error',()=>this.fail(s,'Не удалось запустить загрузку эфира'));
            child.on('close',(code,signal)=>{
                if (s.active && (code || !s.workerEnded)) {
                    const diagnostic=d.diagnostics;
                    if(diagnostic)diagnostic.note('stage',{text:diagnostic.clean('live fetch exit: code='+code+
                        ' signal='+signal+' part='+s.part+' stderr='+why.trim()).slice(0,1200)});
                    // The producer's safe Russian messages contain "VK" and "HLS".
                    // Keep them instead of replacing the actual error with a generic one.
                    const reason=s.workerFailure || why.trim();
                    const message=/^[A-Za-zА-Яа-яЁё0-9 .,–-]+$/.test(reason) ? reason :
                        'Загрузка эфира VK прервалась'+(signal?' ('+signal+')':Number.isInteger(code)?' (код '+code+')':'');
                    this.fail(s,message);
                }
            });
            readline.createInterface({input:child.stdout}).on('line',line=>{
                if (!s.active || line.length>1024) return;
                let ev; try {ev=JSON.parse(line);} catch (e) {return;}
                this.onData(s,ev);
            });
            s.timer=setInterval(()=>this.poll(s),300);
            s.timeout=setTimeout(()=>this.fail(s,'Не удалось подготовить эфир VK'),95000);
        } catch (err) {return Promise.reject(err);}
        return Promise.resolve();
    }

    onData(s,ev) {
        if(ev.ev==='error'){
            const word=v=>typeof v==='string' && /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(v)?v:null;
            const number=v=>Number.isInteger(v)?v:null;
            const message=typeof ev.message==='string'?ev.message.slice(0,240):'';
            s.workerFailure=/^[A-Za-zА-Яа-яЁё0-9 .,–-]+$/.test(message)?message:null;
            const detail={exception:word(ev.exception),reason:word(ev.reason),http:number(ev.http),
                errno:number(ev.errno),cause:word(ev.cause),exit:number(ev.exit),message:s.workerFailure,
                trace:Array.isArray(ev.trace)?ev.trace.slice(-4).map(t=>({file:word(t && t.file),
                    function:word(t && t.function),line:number(t && t.line)})):[]};
            const diagnostic=this.d.diagnostics;
            if(diagnostic)diagnostic.note('stage',{text:diagnostic.clean('live fetch cause: '+JSON.stringify(detail)).slice(0,1200)});
            return;
        }
        if (ev.ev==='end') {s.workerEnded=true;this.pump(s);return;}
        if (!['ready','data'].includes(ev.ev) || !Number.isInteger(ev.part) || ev.part<0 ||
            !Number.isSafeInteger(ev.start) || !Number.isSafeInteger(ev.end) || ev.start<0 || ev.end<=ev.start) return;
        let w=s.windows.find(x=>x.part===ev.part);
        if (!w) {w={part:ev.part,start:ev.start,end:0,ready:false};s.windows.push(w);}
        w.end=ev.end; w.ready=w.ready || ev.ev==='ready'; s.end=Math.max(s.end,ev.end);
        // The producer retains three sealed windows and the window it is filling.
        s.windows=s.windows.filter(x=>x.part>=ev.part-3);
        this.pump(s);
    }

    pump(s) {
        if (!s.active || s.opening || s.choice) return;
        if (s.mode!=='waiting') return;
        const target=s.windows.find(w=>w.ready && w.part===s.part+1);
        if (target) return this.open(s,target);
        if (s.workerEnded) this.d.stop('ended').catch(e=>this.d.log(e.message));
    }

    // A new visible choice may arrive while the old decoder handle is
    // temporarily held by the first window, or by an already issued playFile.
    // Preserve the original session until that request has committed.
    choose(session,valid,begin){
        const s=this.session,d=this.d,b=d.backgroundButtons;
        if(!s || !s.active || b.viewHidden || !session.foreground())return begin(null);
        const a=s.audio,old=s.transfer,grant=d.opts.nativeGrant;
        const issued=old && old.request || a.requestedFile || grant && grant.pending && grant.pending.session===d.opts.idleSession;
        if(!old && !a.activeFile && !(s.opening && (issued || a.connId!==null)))return begin(null);
        const token={},gen=d.gen,view=b.viewEpoch,source=b.revision,route=d.opts.routeRevision;
        const current=()=>s.active && s.epoch===d.audioEpoch && this.session===s && s.choice===token && valid() && d.gen===gen &&
            session.foreground() && !b.viewHidden && b.viewEpoch===view;
        const intact=()=>current() && b.revision===source && d.opts.routeRevision===route;
        const denied=async()=>{
            const change=b.sourceDeparture;
            if(b.revision!==source && change && change.revision===b.revision && await change.result)return;
            if(current())d.emit({ev:'error',scope:'playback',msg:'BMW не подтвердила текущий файл VDrive'});
        };
        s.choice=token;
        const opening=s.opening;
        const pending=s.pending;
        const skip=opening && old && !old.request;
        if(skip)++s.revision; // The old window has not dispatched a native open.
        return (async()=>{
            if(opening){
                await pending;
                if(skip && s.active){s.opening=false;s.mode='waiting';}
            }
            if(!current())return;
            const inherited=s.transfer;
            const h=inherited || b.handle(a);
            const same=()=>intact() && !!h.grant && d.opts.nativeGrant===h.grant && !h.grant.revoked &&
                (inherited ? b.transfer===h && !h.cancelled && !h.request : a.connId===h.id && a.activeFile===h.file);
            const idle=require('./idle_route'),ack=!inherited && !s.confirmed && a.firstOpenAck;
            const settling=ack && ack.file===h.file && Date.now()<ack.at+3500;
            if(settling && same() && !await idle.firstOpenVisible(h,same,ack.at+3500,ack.previous)){
                return denied();
            }
            const proved=h.grant && intact() && await idle.beforeChoice(d.opts,h,session,intact);
            const terminal=!proved && !inherited && same() && s.endProof && s.endProof.terminalSeen &&
                await this.sourceForWindow(s,same,s.endProof) && await idle.liveWindow(a,same,s.endProof);
            if(!current())return;
            if((proved || terminal) && same()){
                if(inherited){s.transfer=null;return begin(h);}
                const taken=b.holdForeground();
                if(taken){if(terminal){taken.liveEnd=s.endProof;taken.terminalChoice=session;s.endProof.releasedForChoice=true;}return begin(taken);}
            }
            if(!opening && intact() && session.previousTrack)return begin(null);
            return denied();
        })().catch(e=>{if(current())d.emit({ev:'error',scope:'playback',msg:e.message});}).then(()=>{
            if(s.choice===token){s.choice=null;if(s.active)this.pump(s);}
        });
    }

    open(s,w) {
        if (!w || !s.active) return;
        const d=this.d, a=s.audio, rev=++s.revision, current=()=>s.active && s.revision===rev && s.epoch===d.audioEpoch;
        const file=path.join(s.dir,'w'+w.part,'audio.m4a');
        s.opening=true; s.mode='opening'; s.lastNative=null; s.confirmed=false; s.ms=0;
        s.pending=(async()=>{
            await bounded(d.audio.init(),70000,'Штатный плеер BMW недоступен');
            if (!current()) return;
            // Reuse the existing proxies without the VOD handoff or sweeping other routes.
            a.cc=d.audio.cc; a.mp=d.audio.mp; a.mediaButtons=d.audio.mediaButtons;
            if(s.transfer){
                await d.backgroundButtons.open(s.transfer,a,file,current);
                s.transfer=null;
            } else if (a.connId===null) await a.play(file,current);
            else {
                if (!await bounded(a.route(a.connId),1800,'BMW не ответила на запрос звука')) throw new Error('BMW переключила источник звука');
                const verify=async()=>{
                    if(!current())return;
                    const receipt=s.playedWindow;
                    const b=d.backgroundButtons;
                    const source=b && b.revision;
                    const sameSource=()=>current() && (!b || b.revision===source);
                    const prior=receipt && receipt.sourceRevision===source ? receipt : null;
                    if(!await this.sourceForWindow(s,sameSource,s.endProof) || !await require('./idle_route').liveWindow(a,sameSource,s.endProof,false,prior)){
                        if(!current())return;
                        // No per-file authority remains, including for error cleanup.
                        if(a.grant)a.grant.revoked=true;
                        throw Error('BMW не подтвердила прежнюю дорожку эфира');
                    }
                };
                if (current()) await a.replay(file,d.opts.retireNativeAudio?verify:null,current);
            }
            if (!current()) return;
            s.sourceAtOpen=d.backgroundButtons && d.backgroundButtons.revision;
            s.endProof=null; s.playedWindow=null; s.mode='window'; s.part=w.part; s.openedAt=Date.now();
            s.clockAt=s.routeAt=s.openedAt; s.expected=w; s.pollError=false;
        })().catch(e=>{if(current())this.fail(s,e.message);}).then(()=>{
            if(current()){s.opening=false;this.pump(s);}
        });
    }

    async sourceForWindow(s,current,end){
        const d=this.d,b=d.backgroundButtons;
        if(!b)return true;
        if(d.client && !b.viewHidden){
            if(s.sourceAtOpen===b.revision)return true;
            const chosen=await b.selected(d.client,true);
            if(!current() || !chosen || chosen.revision!==b.revision)return false;
            if(chosen.id)return true;
            if(!chosen.unavailable)return false;
        }
        if(end && end.source){
            const w=end.source;
            const selected=await b.selected(d.client,true);
            if(!current() || d.client!==w.client || !selected || selected.revision!==w.revision ||
                    b.routeRevision!==w.route)return false;
            if(selected.id)return selected.id===w.id;
            return (selected.unavailable || selected.serviceOnly) && w.id==='front:'+s.audio.connId &&
                w.front!==undefined && d.opts.frontWatch && d.opts.frontWatch.ready && w.front===d.opts.frontWatch.revision;
        }
        const h=b.handle(s.audio);
        const id=await b.proof(h,current,true);
        if(!id || !current())return false;
        if(end)end.source={id,client:d.client,revision:b.revision,route:b.routeRevision,front:h.frontEpoch};
        return true;
    }

    async poll(s) {
        if (!s.active || s.polling || s.seeking || s.opening || s.choice || s.mode!=='window') return;
        const rev=s.revision, mode=s.mode, now=Date.now(), current=()=>s.active && s.epoch===this.d.audioEpoch && rev===s.revision && s.mode===mode;
        s.polling=true;
        try {
            if (!s.routeAt || now-s.routeAt>1600) {
                s.routeAt=now;
                if (!await bounded(s.audio.route(s.audio.connId),1800,'BMW не ответила на запрос звука')) {if(current())this.fail(s,'BMW переключила источник звука');return;}
            }
            const t=await s.audio.currentTime();
            if (!current())return;
            const expected=s.expected && s.expected.end-s.expected.start;
            if(s.confirmed && t && t.total>0 && Math.abs(t.total-expected)<1500 &&
                    t.elapsed>=0 && t.elapsed<=t.total){
                // Get ownership during playback. A coarse native clock may go
                // directly from the middle of the window to terminal STOP.
                // Refresh near EOF when possible for a decoder that closes its FD.
                const near=t.elapsed>=t.total-1200;
                if(!s.endProof || (near && s.endProof.elapsed<t.total-1200 && t.elapsed<t.total)){
                    const end=await require('./idle_route').captureLiveEnd(s.audio,current,t);
                    if(end && await this.sourceForWindow(s,current,end) && current())s.endProof=end;
                }
                if(s.endProof && !s.endProof.lost && s.endProof.total===t.total && t.elapsed>=t.total-350)
                    s.endProof.terminalSeen=true;
            }
            if(!current())return;
            this.time(s,t);
            if(current() && mode==='window' && s.confirmed && s.endProof && s.endProof.file===s.audio.activeFile &&
                    s.endProof.terminalSeen && t && t.elapsed===s.ms && now-s.clockAt>=250 && now-s.clockAt<3000){
                const value=await s.audio.mp.getValue('playerState',600);
                const state=value && value.playerState || value;
                if(current() && ['PLAYER_STATE_PAUSE','PLAYER_STATE_STOP'].includes(state))this.nextWindow(s);
            }
        } catch(e) { /* A transient getter timeout is retried before the bounded stall deadline. */ }
        finally {s.polling=false;}
        if (!current())return;
        const age=Date.now()-s.clockAt;
        if (age>(s.confirmed?11000:8000)) this.fail(s,'BMW не начала воспроизводить звуковую дорожку эфира');
    }

    time(s,t) {
        if(!s||!s.active||s.epoch!==this.d.audioEpoch)return;
        if (!t || !Number.isFinite(t.elapsed) || t.elapsed<0) return;
        const ms=t.elapsed, total=Number(t.total), now=Date.now(), window=s.expected, mode=s.mode;
        const duration=window.end-window.start;
        if (mode==='window' && (!(total>1) || Math.abs(total-duration)>Math.max(1500,duration*0.025)))return;
        const last=s.lastNative;
        // An elapsed position near the beginning, followed by a genuine advance, rejects queued ticks from an old file.
        if (!s.confirmed && !last && ms>Math.max(3800,now-s.openedAt+1500))return;
        if (s.confirmed && last && (ms<last.ms-100 || ms-last.ms>Math.max(1800,now-last.at+1000)))return;
        // Repeated getter samples describe the same clock point. Measure the
        // next advance from its first observation, not from the last poll.
        if(!last || last.ms!==ms)s.lastNative={ms:ms,at:now};
        if (last && ms>last.ms && ms-last.ms<Math.max(1800,now-last.at+1000)) {
            if(!s.confirmed && mode==='window' && Number.isInteger(s.cursor)){
                const cursor=Buffer.from(('0000000000'+s.part).slice(-10));
                fs.writeSync(s.cursor,cursor,0,cursor.length,0);
            }
            if(!s.confirmed && s.audio.grant){
                s.playedWindow={grant:s.audio.grant,file:s.audio.activeFile,id:s.audio.connId,total,
                    routeRevision:this.d.opts.routeRevision||0,sourceRevision:s.sourceAtOpen};
            }
            s.confirmed=true; s.ms=ms; s.clockAt=now;
            if(s.audio.confirmOpen)s.audio.confirmOpen();
            if(this.d.backgroundButtons)this.d.backgroundButtons.warm();
            if(s.audio.mediaButtons && !s.audio.mediaButtons.displaced &&
                    !(s.audio.mediaButtons.active && s.audio.mediaButtons.active.enabled && s.audio.mediaButtons.active.current()) &&
                    now>=(s.armAfter || 0) && (s.armAttempts || 0)<5) {
                s.armAfter=now+1000; s.armAttempts=(s.armAttempts || 0)+1;
                s.audio.enableButtons(()=>s.active && this.session===s && s.confirmed).catch(e=>this.d.log(e.message));
            }
            clearTimeout(s.timeout);
            const timeline=ms+(mode==='window'?window.start:0);
            this.frame(s,timeline);
            this.d.elapsed=timeline;s.timeline=timeline;
            const was=s.buffered;s.buffered=false;
            if (this.d.state!=='playing')this.d.setState('playing');
            else if(was)this.d.sendState();
            this.d.emit({ev:'time',elapsed:timeline,total:0});
        }
        // Issue playFile for the next sealed window on the same connection, after the last audio samples.
        if (mode==='window' && s.confirmed && total>0 && ms>=total-40) this.nextWindow(s);
    }

    state(v) {
        const s=this.session;
        if (!s || !s.active || s.epoch!==this.d.audioEpoch || s.opening || s.choice || !s.confirmed || s.mode!=='window' || v!=='PLAYER_STATE_STOP') return;
        if (s.expected.end-s.expected.start-s.ms<1800) this.nextWindow(s);
    }

    error() {
        // Native errors may belong to the displaced file. poll() confirms a
        // failed active window from its bounded native-clock deadline.
    }

    nextWindow(s) {
        if(s.mode!=='window')return;
        s.mode='waiting'; s.confirmed=false; s.buffered=true; this.d.sendState(); this.pump(s);
    }

    frame(s,timeline) {
        const w=s.windows.find(x=>timeline>=x.start && timeline<x.end);
        if (!w) return;
        const d=this.d;
        if(!d.videoOn){s.videoPart=null;return;}
        if (s.videoPart!==w.part || !d.child) {
            if (s.videoPart===w.part && ++s.videoRetries>1) return this.fail(s,'Видеодекодер BMW не запустился');
            if (s.videoPart!==w.part) s.videoRetries=0;
            d.killYtdec();d.cur.dir=path.join(s.dir,'w'+w.part);s.videoPart=w.part;
            d.spawnYtdec(Math.max(0,timeline-w.start));
        }
        const mono=process.hrtime();
        d.toYtdec('clock '+Math.max(0,timeline-w.start)+' '+Math.floor(mono[0]*1000+mono[1]/1e6));
    }

    fail(s,message) {
        if (s.active && s.epoch===this.d.audioEpoch) this.d.failPlayback(message).catch(e=>this.d.log(e.message));
    }

    async pause(on) {
        const d=this.d,c=d.cur;
        if (!c || !c.live)return;
        if (!on && d.state==='paused') return d.play(c.id,c.rect,c.fill,0,d.lastQuality,null,null,d.queue,d.queueIndex);
        if (!on || !this.session || d.state!=='playing')return;
        d.killYtdec(); d.paused=true; d.setState('paused');
        await this.stop();
    }

    yieldAudio(){
        const s=this.session;if(!s)return;
        s.skipAudioRelease=true;s.active=false;s.revision++;
        this.d.killYtdec();this.d.paused=true;
        this.stop().catch(e=>this.d.log('live local yield: '+e.message));
    }

    detach(s) {
        if(this.session!==s)return;
        s.active=false; clearInterval(s.timer);clearTimeout(s.timeout);this.session=null;
    }

    stop() {
        const s=this.session;
        if(!s)return Promise.resolve();
        if(s.stopping)return s.stopping;
        s.active=false;clearInterval(s.timer);clearTimeout(s.timeout);
        s.stopping=this.finish(s);
        return s.stopping;
    }

    async finish(s) {
        const d=this.d;
        try {
            if(s.child && s.child.exitCode===null && !s.child.signalCode) {
                s.child.kill('SIGTERM');
                const killer=setTimeout(()=>s.child.kill('SIGKILL'),1500);
                await s.exit;clearTimeout(killer);
            }
            await s.pending;
            if(!s.skipAudioRelease && s.audio && s.audio.connId!==null){
                const a=s.audio;
                if(d.opts.retireNativeAudio || await bounded(a.route(a.connId),1800,'BMW не ответила на запрос звука').catch(()=>false))
                    await a.release();
            }
        } catch(e){d.log('live close: '+e.message);}
        finally {
            if(Number.isInteger(s.cursor)){fs.closeSync(s.cursor);s.cursor=null;}
            try{d.rmTree(s.dir);}catch(e){d.log('live cache: '+e.message);}
            if(this.session===s)this.session=null;
        }
    }
}
module.exports={LivePlayer,FRAME};
