'use strict';
// Passive recorder plus bounded read-only queries on failure. No control RPCs
// are initiated here. Raw media/auth/search payloads are never recorded.
const fs=require('fs'),path=require('path'),crypto=require('crypto'),ident=require('./audio_identity');
const unwrap=(v,k)=>v && Object.prototype.hasOwnProperty.call(v,k)?v[k]:v;
const num=v=>Number.isFinite(v)?v:null;
const tag=v=>typeof v==='string' && /^[A-Za-z_][A-Za-z0-9_.:-]{0,70}$/.test(v)?v:null;
const wait=(promise,ms)=>new Promise(resolve=>{
    let done=false;const finish=v=>{if(!done){done=true;clearTimeout(timer);resolve(v);}};
    const timer=setTimeout(()=>finish({ok:false,timeout:true}),ms);
    Promise.resolve(promise).then(v=>finish({ok:true,value:v}),error=>finish({ok:false,error}));
});
const HEAD=512*1024,MAX_RECORD=48000;
class Diagnostics {
    constructor(d,version){
        this.d=d;this.version=version;this.salt=crypto.randomBytes(16);this.serial=0;
        this.events=[];this.critical=[];this.cache={};this.proxies=new WeakSet();this.reports=new Map();this.pending=new Set();
        this.objectIDs=new WeakMap();this.objectSerial=0;this.eventSerial=0;this.rpcSerial=0;this.hudAttempts=new Map();
        this.readHistory();
    }
    audio(){const d=this.d,s=d.cur && d.cur.live && d.live && d.live.session;return s?s.audio:d.audio;}
    hash(v){
        if(v===undefined || v===null)return null;
        const b=Buffer.isBuffer(v)?v:Buffer.from(typeof v==='string'?v:JSON.stringify(v));
        return crypto.createHash('sha256').update(this.salt).update(b).digest('hex').slice(0,12);
    }
    clean(v){
        let s=String(v===undefined?'':v).slice(0,6000);
        s=s.replace(/\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*:\s*[^\r\n]+/gi,'[credential header]')
            .replace(/(["'](?:access[_-]?token|refresh[_-]?token|token|password|secret|cookie|authorization|auth[_-]?code|login|email)["']\s*:\s*)("(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$))/gi,'$1"[secret]"')
            .replace(/((?:access[_-]?token|refresh[_-]?token|token|password|secret|cookie|authorization|auth[_-]?code|login|email)\s*[:=]\s*)("(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|[^\r\n,;}]+)/gi,'$1[secret]')
            .replace(/\b(?:Basic|Bearer)\s+[A-Za-z0-9+/_=.-]+/gi,'[credential]')
            .replace(/\b(?:https?|file):\/\/[^\s"'<>]+/gi,'[url]')
            .replace(/\/(?:var|run|tmp|home|mnt|etc|usr|opt|dev)\/[^\s"'<>),:]*/g,'[path]')
            .replace(/[A-Za-z0-9_-]{32,}/g,'[opaque]');
        // Redact credential labels before replacing a title such as "password".
        const c=this.d.cur;
        for(const value of [c && c.id,c && c.title].concat(this.d.queue || []))
            if(typeof value==='string' && value.length>=3)s=s.split(value).join('[media]');
        return s.slice(0,1800);
    }
    objectID(value){
        if(!value || (typeof value!=='object' && typeof value!=='function'))return value;
        if(!this.objectIDs.has(value))this.objectIDs.set(value,++this.objectSerial);
        return this.objectIDs.get(value);
    }
    token(){
        const d=this.d,a=this.audio(),g=a && a.grant,b=d.backgroundButtons,w=d.opts.frontWatch;
        const p=d.nativePlaylist,s=p && a && a.mp && p.players.get(a.mp);
        const parts=[d.gen,d.cur,a,a && a.mp,a && a.cc,a && a.activeFile,a && a.requestedFile,
            a && a.opened,a && a.opened && a.opened.dev,a && a.opened && a.opened.ino,
            a && a.firstOpenAck,a && a.firstOpenAck && a.firstOpenAck.at,a && a.connId,g,g && g.seen,g && g.revoked,g && g.revision,
            d.opts.nativeGrant,d.opts.routeRevision,b,b && b.revision,w,w && w.revision,s && s.receipt];
        return {parts,signature:this.hash(parts.map(v=>this.objectID(v)))};
    }
    sameToken(t){const other=this.token();return t.parts.length===other.parts.length && t.parts.every((x,i)=>x===other.parts[i]);}
    context(){
        const d=this.d,a=this.audio(),g=a && a.grant,b=d.backgroundButtons,c=d.cur;
        return {generation:num(d.gen),state:tag(d.state),live:!!(c && c.live),paused:!!d.paused,
            elapsed:num(d.elapsed),total:num(d.total),head:!!d.head,headWait:!!d.headWait,
            switching:!!d.switching,buffering:!!d.streamWait,queueIndex:num(d.queueIndex),queueLength:(d.queue || []).length,
            expectedRoute:a?num(a.connId):null,grant:g?{id:num(g.id),seen:!!g.seen,revoked:!!g.revoked,
                borrowed:!!g.borrowed,revision:num(g.revision),active:d.opts.nativeGrant===g}:null,
            routeRevision:num(d.opts.routeRevision),sourceRevision:b?num(b.revision):null,
            transfer:!!(b && b.transfer),clientConnected:!!d.client,viewHidden:!!(b && b.viewHidden),
            requestedFile:a?this.hash(a.requestedFile):null,activeFile:a?this.hash(a.activeFile):null};
    }
    value(key,value,a){
        const v=unwrap(value,key),p=this.d.nativePlaylist,s=p && a && a.mp && p.players.get(a.mp),c=s && s.receipt;
        if(key==='currentItemId'){
            const bytes=Buffer.isBuffer(v)?v:Array.isArray(v) && v.every(x=>Number.isInteger(x) && x>=0 && x<=255)?Buffer.from(v):null;
            const row=bytes && c && c.rows.find(r=>bytes.equals(Buffer.from(r.native,'ascii')));
            return {type:Buffer.isBuffer(v)?'Buffer':Array.isArray(v)?'Array':typeof v,bytes:bytes?bytes.length:typeof v==='string'?Buffer.byteLength(v):null,
                digest:bytes?this.hash(bytes):typeof v==='string'?this.hash(v):null,row:row?row.pos:null,
                activeFile:!!(bytes && a && a.activeFile && bytes.equals(Buffer.from(a.activeFile))),
                requestedFile:!!(bytes && a && a.requestedFile && bytes.equals(Buffer.from(a.requestedFile)))};
        }
        if(key==='currentItemPosition')return {position:v?num(v.position):null,totalNumber:v?num(v.totalNumber):null,
            base:s?num(s.positionBase):null,publishedRows:c?c.rows.length:null};
        if(key==='currentItemTime')return v?{elapsed:num(v.elapsed),total:num(v.total)}:null;
        if(key==='playerState')return tag(v) || (Number.isInteger(v)?v:'UNKNOWN');
        if(key==='listOfMainConnections'){
            if(!Array.isArray(v))return null;
            const rows=v.slice(0,24),expected=v.find(r=>r && a && r.mainConnectionID===a.connId);
            if(expected && !rows.includes(expected))rows.push(expected);
            return {total:v.length,truncated:v.length>rows.length,rows:rows.map(r=>({
            id:r?num(r.mainConnectionID):null,source:r?num(r.sourceID):null,sink:r?num(r.sinkID):null,
            state:r?(tag(r.connectionState) || num(r.connectionState)):null}))};
        }
        if(key==='currentItemPath')return {array:Array.isArray(v),entries:Array.isArray(v)?v.slice(0,12).map(r=>({
            digest:r && typeof r.name==='string'?this.hash(r.name):null,
            active:!!(r && a && r.name===a.activeFile),requested:!!(r && a && r.name===a.requestedFile)})):[]};
        if(key==='currentItemMetadata')return {array:Array.isArray(v),count:Array.isArray(v)?v.length:null,
            fields:Array.isArray(v)?v.slice(0,40).map(r=>{
                const k=r && r.key,w=r && r.value && r.value.stringValue;
                const identity=[16,42,'FILE_NAME','DESCRIPTION'].includes(k);
                return {key:typeof k==='number'?k:tag(k),present:typeof w==='string' && !!w,
                    digest:identity && w?this.hash(w):undefined,
                    active:identity && a?ident.provesFile([r],{file:a.activeFile,marker:a.activeMarker}):undefined,
                    requested:identity && a?ident.provesFile([r],{file:a.requestedFile,marker:a.requestedMarker}):undefined,
                    virtualRow:identity && c && typeof w==='string'?((c.rows.find(x=>x.native===w) || {}).pos):undefined};
            }):[]};
        if(['menu','playerMetadata','trackProgress'].includes(key))return v?{
            sink:tag(v.sink) || num(v.sink),entry:num(Number(key==='menu'?v.selectedEntryId:v.menuEntry)),
            track:this.hash(v.trackId),elapsed:num(v.elapsed),total:num(v.total)}:null;
        if(key==='playbackErrorEvent')return {event:tag(v && v.event) || tag(v)};
        return {type:Array.isArray(v)?'Array':typeof v};
    }
    note(kind,data){
        try{
            const event={id:++this.eventSerial,at:Date.now(),gen:num(this.d.gen),kind,data};
            if(kind==='native' && data.key==='currentItemTime'){
                const last=this.events[this.events.length-1];
                if(last && last.kind===kind && last.data.key===data.key && event.at-last.at<500)return;
            }
            this.events=this.events.filter(x=>event.at-x.at<90000).slice(-159).concat(event);
            if(/^(rpc|rpc-result|command|stage|hud\.)/.test(kind))this.critical=this.critical.filter(x=>event.at-x.at<90000).slice(-47).concat(event);
        }catch(e){/* Recording must never change playback. */}
    }
    timeline(){
        const seen=new Set();return this.events.slice(-48).concat(this.critical).filter(e=>{
            if(seen.has(e.id))return false;seen.add(e.id);return true;
        }).sort((a,b)=>a.id-b.id);
    }
    mergeTrace(r){
        const events=new Map((r.trace || []).map(e=>[e.id,e]));
        const last=r.trace && r.trace.length?r.trace[r.trace.length-1].id:0;
        for(const e of this.timeline())if(e.id>last)events.set(e.id,e);
        r.trace=Array.from(events.values()).sort((a,b)=>a.id-b.id);
    }
    command(m){
        if(!m || typeof m.cmd!=='string')return;
        this.note('command',{name:tag(m.cmd),target:num(m.ms),direction:tag(m.direction),
            requestId:num(m.requestId),media:m.id?this.hash(m.id):null,hasCode:m.cmd==='auth_code'});
    }
    log(message){
        if(typeof message!=='string')return;
        message=message.replace(/^thumb [A-Za-z0-9_-]{11}:/,'thumbnail:');
        const thumbnail=/^(thumbnail:|thumb cache:)/.test(message);
        const caught=thumbnail || /^(fault:|someip not ready:|someip handler:|setTime failed:|PLAY failed:|STOP failed:|metadata config:|media buttons:.*failed)/.test(message);
        if(!caught && !/^(audio reopen:|audio position:|audio stopped|audio ended|connect |playFile |replay |media buttons: native|cluster selection:)/.test(message))return;
        this.note('stage',{text:this.clean(message).slice(0,400)});
        if(caught && !/^fault:/.test(message)){
            const safe=this.clean(message),now=Date.now();this.caughtErrors=this.caughtErrors || new Map();
            const last=this.caughtErrors.get(safe);
            if(last!==undefined && now-last>=0 && now-last<30000)return;
            this.caughtErrors.set(safe,now);if(this.caughtErrors.size>40)this.caughtErrors.delete(this.caughtErrors.keys().next().value);
            this.report(safe,thumbnail?'thumbnails':'runtime',thumbnail?'D_THUMBNAIL':null,'warning');
        }
    }
    rpcArgs(name,args){
        args=args || {};
        if(name==='playFile')return {file:this.hash(args.path),kind:typeof args.path==='string' && /audio\.head/.test(args.path)?'head':'file'};
        if(name==='createPlaylist')return {rows:Array.isArray(args.newPlaylist)?args.newPlaylist.slice(0,8).map(x=>({position:num(x.pos),id:this.hash(x.id)})):null};
        return {source:num(args.sourceID),sink:num(args.sinkID),route:num(args.mainConnectionID),
            time:num(args.newTimeElapsed),button:tag(args.button),action:tag(args.action)};
    }
    observe(role,key,v,a,token){
        const value=this.value(key,v,a),entry={at:Date.now(),generation:num(this.d.gen),token:(token || this.token()).signature,value};
        this.cache[role+'.'+key]=entry;this.note('native',{role,key,value});
    }
    instrument(proxy,role){
        if(!proxy || this.proxies.has(proxy))return proxy;
        this.proxies.add(proxy);const self=this;
        for(const method of ['getValue','callMethod']){
            const original=proxy[method];if(typeof original!=='function')continue;
            try{proxy[method]=function(){
                const args=arguments,name=args[0],start=Date.now(),a=self.audio(),generation=self.d.gen,token=self.token();
                const callId=++self.rpcSerial;
                if(method==='callMethod')self.note('rpc',{callId,role,method:tag(name),generation,args:self.rpcArgs(name,args[1])});
                const complete=(ok,value)=>{
                    try{
                        const coherent=self.sameToken(token);
                        if(method==='getValue' && ok && coherent)self.observe(role,name,value,a,token);
                        else if(method==='getValue' && ok)self.note('native-stale-reply',{callId,role,key:name,requestGeneration:generation,
                            value:self.value(name,value,a),contextChanged:true});
                        else self.note(method==='getValue'?'native-read-error':'rpc-result',{callId,role,method:tag(name),requestGeneration:generation,ok,contextChanged:!coherent,ms:Date.now()-start,
                            EntError:ok && value?tag(value.EntError) || num(value.EntError):null,
                            amError:ok && value?tag(value.amError) || num(value.amError):null,
                            result:ok && value?tag(value.result) || num(value.result):null,
                            returnedRoute:ok && value?num(value.mainConnectionID):null,
                            error:!ok?{code:tag(value && value.code),message:self.clean(value && value.message || value).slice(0,200)}:null});
                    }catch(e){}
                    if(!ok)throw value;return value;
                };
                let result;try{result=original.apply(this,args);}catch(e){return complete(false,e);}
                return result && typeof result.then==='function'?result.then(v=>complete(true,v),e=>complete(false,e)):complete(true,result);
            };}catch(e){self.note('trace-unavailable',{role,method});}
        }
        const subscribe=proxy.subscribe;
        if(typeof subscribe==='function')try{proxy.subscribe=function(spec){
            const input=Object.assign({},spec,{onReceive(v){
                try{self.observe(role,spec.name,v,self.audio());}catch(e){}
                return spec.onReceive.apply(this,arguments);
            }});
            return subscribe.call(this,input);
        };}catch(e){this.note('trace-unavailable',{role,method:'subscribe'});}
        return proxy;
    }
    classify(message,scope,code){
        if(typeof code==='string' && /^(?:S_|H_|D_)[A-Z_]{1,40}$/.test(code))return code;
        if(/internal error|fault:/i.test(message))return 'D_INTERNAL';
        if(/ENOSPC|storage|мест[ао]|disk/i.test(message))return 'D_STORAGE';
        if(/ENOTFOUND|EAI_|ECONN|TLS|certificate|HTTP\s*[45]\d\d|сеть|интернет/i.test(message))return 'D_NETWORK';
        if(/аудиомаршрут.*занят|audio.*busy/i.test(message))return 'D_ROUTE_BUSY';
        if(/источник|focus/i.test(message))return 'D_SOURCE';
        if(/состояние аудиоплеера|текущий файл|ownership/i.test(message))return 'D_OWNERSHIP';
        if(/playFile|ITEM_UNPLAYABLE|PLAYLIST_EMPTY/.test(message))return 'D_AUDIO_OPEN';
        if(/audio connect|подключени[ея]|SOME\/IP|Service unavailable/i.test(message))return 'D_AUDIO_SERVICE';
        if(/ytdec|decoder|декодер|ffmpeg/i.test(message))return 'D_DECODER';
        if(/эфир|трансляц|live|hls|m3u8/i.test(message))return 'D_LIVE';
        if(/timed? ?out|ETIMEDOUT|тайм/i.test(message))return 'D_TIMEOUT';
        return {auth:'D_AUTH',feed:'D_CATALOG',results:'D_SEARCH',cache:'D_CACHE',remote:'D_REMOTE',playback:'D_PLAYBACK'}[scope] || 'D_UNKNOWN';
    }
    make(message,scope,code,severity,seek,operation){
        const clean=this.clean(message),at=Date.now(),ref=at.toString(36)+'-'+(++this.serial).toString(36)+'-'+process.pid.toString(36);
        const r={schema:1,ref,at:new Date(at).toISOString(),version:this.version,code:this.classify(clean,scope,code),
            scope:tag(scope) || 'app',severity:severity || 'error',message:clean.slice(0,700),context:this.context(),
            cached:JSON.parse(JSON.stringify(this.cache)),trace:JSON.parse(JSON.stringify(this.timeline())),
            operation:operation || undefined,seek:seek?JSON.parse(JSON.stringify(seek)):undefined};
        const token=this.token();r.context.token=token.signature;
        for(const key of Object.keys(r.cached))r.cached[key].sameContext=r.cached[key].token===token.signature;
        r.message=/^\[[A-Z_]+\]/.test(r.message)?r.message:'['+r.code+'] '+r.message;
        this.latestRef=r.ref;this.reports.set(r.ref,r);this.trim();this.persist(r);return r;
    }
    trim(){while(this.reports.size>12)this.reports.delete(this.reports.keys().next().value);}
    persist(r){
        try{
            const root=this.d.opts.logDir;if(!root)return;
            if(!fs.existsSync(root))fs.mkdirSync(root,0o700);
            r.persisted=true;
            let data=JSON.stringify(r)+'\n';
            while(Buffer.byteLength(data)>MAX_RECORD && r.trace.length){
                const regular=r.trace.findIndex(e=>!/^(rpc|rpc-result|command|stage|hud\.)/.test(e.kind));
                r.trace.splice(regular>=0?regular:0,1);r.traceDropped=(r.traceDropped || 0)+1;data=JSON.stringify(r)+'\n';
            }
            while(Buffer.byteLength(data)>MAX_RECORD && Object.keys(r.cached || {}).length){
                delete r.cached[Object.keys(r.cached)[0]];r.cachedDropped=(r.cachedDropped || 0)+1;data=JSON.stringify(r)+'\n';
            }
            if(Buffer.byteLength(data)>MAX_RECORD){r.persisted=false;return;}
            const file=path.join(root,'diagnostics.jsonl');
            try{if(fs.statSync(file).size+Buffer.byteLength(data)>HEAD){
                try{fs.unlinkSync(file+'.1');}catch(e){if(e.code!=='ENOENT')throw e;}
                fs.renameSync(file,file+'.1');
            }}catch(e){if(e.code!=='ENOENT')throw e;}
            fs.appendFileSync(file,data,{mode:0o600});
            if(r.ref===this.latestRef){
                const dest=path.join(this.d.opts.stateDir,'diagnostics-last.json');
                fs.writeFileSync(dest+'.tmp',data,{mode:0o600});fs.renameSync(dest+'.tmp',dest);
            }
            r.persisted=true;
        }catch(e){r.persisted=false;}
    }
    readHistory(){
        for(const file of ['diagnostics.jsonl.1','diagnostics.jsonl'])try{
            const f=path.join(this.d.opts.logDir,file);if(fs.statSync(f).size>HEAD+MAX_RECORD)continue;
            for(const line of fs.readFileSync(f,'utf8').split('\n'))try{
                const r=JSON.parse(line);
                if(r.schema===1 && typeof r.ref==='string' && typeof r.message==='string' && /^([DSH]_)[A-Z_]+$/.test(r.code)){
                    this.reports.set(r.ref,r);this.latestRef=r.ref;this.trim();
                }
            }catch(e){}
        }catch(e){}
    }
    async probe(r,current){
        const a=this.audio(),fields=['playerState','currentItemTime','currentItemPath','currentItemMetadata','currentItemId','currentItemPosition'];
        const token=this.token(),results={};r.captureGeneration=this.d.gen;
        const unavailable=reason=>({ok:false,reason});
        const failed=v=>({ok:false,timeout:!!v.timeout,reason:v.timeout?'deadline':this.clean(v.error && v.error.message || v.error || 'read rejected')});
        const query=async(proxy,key,timeout,limit)=>{
            const begin=Date.now(),v=await wait(Promise.resolve().then(()=>proxy.getValue(key,timeout)),limit);
            return Object.assign(v.ok?{ok:true,value:this.value(key,v.value,a)}:failed(v),
                {at:Date.now(),ms:Date.now()-begin,sameContext:this.sameToken(token)});
        };
        const tasks=fields.map(async key=>{
            if(!a || !a.mp){results[key]=unavailable('MediaPlayer unavailable');return;}
            results[key]=await query(a.mp,key,600,750);
        });
        tasks.push((async()=>{
            if(!a || !a.cc){results.routes=unavailable('CommandControl unavailable');return;}
            results.routes=await query(a.cc,'listOfMainConnections',600,750);
        })());
        tasks.push((async()=>{
            const keys=['menu','playerMetadata','trackProgress'],reply=await wait(Promise.resolve(this.d.opts.frontProxy),250);
            if(!reply.ok || !reply.value){for(const k of keys)results['front.'+k]=reply.ok?unavailable('FRONT proxy unavailable'):failed(reply);return;}
            await Promise.all(keys.map(async k=>{
                results['front.'+k]=await query(reply.value,k,400,500);
            }));
        })());
        await wait(Promise.all(tasks),900);
        for(const key of fields.concat(['routes','front.menu','front.playerMetadata','front.trackProgress']))
            if(!results[key])results[key]=unavailable('collector deadline');
        if(!current() || !this.sameToken(token))results.contextChanged=true;
        r.snapshot=JSON.parse(JSON.stringify(results));
        this.mergeTrace(r);
        try{r.identity=!results.contextChanged && a?{activeFD:!!(a.activeFile && ident.engineHasFile(a.activeFile,a.opened)),
            requestedFD:!!(a.requestedFile && a.requestedStamp && ident.engineHasFile(a.requestedFile,a.requestedStamp))}:null;}catch(e){}
    }
    beginPlayback(message,seek){return this.make(message,'playback',seek && seek.error && seek.error.code,'error',seek);}
    async finishPlayback(r,current){
        try{await this.probe(r,current);}catch(e){r.snapshot={unavailable:true,reason:this.clean(e && e.message || e)};}
        if(!current())r.cancelled=true;
        this.persist(r);return this.public(r);
    }
    async playback(message,seek,current){
        return this.finishPlayback(this.beginPlayback(message,seek),current);
    }
    report(message,scope,code,severity,operation){
        const gen=this.d.gen,cur=this.d.cur,r=this.make(message,scope,code,severity,null,operation),current=()=>this.d.gen===gen && this.d.cur===cur;
        const work=this.probe(r,current).catch(()=>{r.snapshot={unavailable:true};}).then(()=>{
            this.persist(r);this.d.emit({ev:'diagnostic_update',diagnostic:this.public(r)});
        }).catch(()=>{});
        this.pending.add(work);work.then(()=>this.pending.delete(work));return this.public(r);
    }
    enrich(event){
        if(!event || event.diagnostic)return event;
        const error=event.ev==='error'?(event.msg || event.error):typeof event.error==='string'?event.error:
            event.ev==='auth' && event.state==='error'?(event.error || event.msg || 'Ошибка входа'):
            event.ev==='cache' && event.cleared===false?'Не удалось очистить весь кэш':null;
        if(!error)return event;
        const scope=event.scope || (event.ev==='cache_status'?'cache':event.ev);
        const diagnostic=this.report(error,scope,event.code,null,{event:tag(event.ev),requestId:num(event.requestId),category:tag(event.which)});
        const out=Object.assign({},event,{diagnostic,code:diagnostic.code,ref:diagnostic.ref,details:diagnostic.details});
        if(event.msg!==undefined || event.ev==='error')out.msg=diagnostic.message;
        if(event.error!==undefined || event.ev==='cache' && event.cleared===false)out.error=diagnostic.message;
        return out;
    }
    hud(step,data,code){
        this.note('hud.'+step,data);
        const attempt=data && data.attempt;
        if(attempt && this.hudAttempts.has(attempt))for(const ref of this.hudAttempts.get(attempt)){
            const r=this.reports.get(ref);
            if(r){
                this.mergeTrace(r);r.hudOutcome=step;
                if(/^(complete|play-result|fallback-result)/.test(step)){this.persist(r);this.d.emit({ev:'diagnostic_update',diagnostic:this.public(r)});}
            }
        }
        if(code){
            const reason={H_EPOCH:'Выбор HUD отменён новым событием',H_UNMAPPED:'Строка HUD не распознана',
                H_FILE:'Текущий файл HUD не подтверждён',H_SOURCE:'Источник HUD не подтверждён',
                H_CHANGED:'Выбор HUD изменился при чтении',H_CONTEXT:'Условия выбора HUD изменились',
                H_READ:'Не прочитано состояние выбора HUD',H_SAME:'HUD запустил текущий ролик повторно',
                H_SUBSCRIBE:'Не подключены события выбора HUD',H_PLAYLIST:'Список HUD отключён после ошибки BMW',
                H_FALLBACK:'Нативное событие обработано без перехода к другой строке'}[code] || step;
            const report=this.report(reason,'hud',code,code==='H_FALLBACK'?'info':'warning',{attempt});
            if(attempt){this.hudAttempts.set(attempt,(this.hudAttempts.get(attempt) || []).slice(-11).concat(report.ref));
                if(this.hudAttempts.size>12)this.hudAttempts.delete(this.hudAttempts.keys().next().value);}
        }
    }
    details(r){
        const c=r.context || {},s=r.snapshot || {},routes=s.routes && s.routes.value ||
            r.cached && r.cached['CommandControl.listOfMainConnections'] && r.cached['CommandControl.listOfMainConnections'].value || [];
        const state=s.playerState && s.playerState.value || r.cached && r.cached['MediaPlayer.playerState'] && r.cached['MediaPlayer.playerState'].value || '?';
        const routeRows=Array.isArray(routes)?routes:routes.rows;
        const rows=Array.isArray(routeRows)?routeRows.map(x=>x.id+': '+x.source+'→'+x.sink+' '+x.state).join('; '):'нет данных';
        const text=[r.message,'Запись: '+r.ref+' · версия '+r.version,'Раздел: '+r.scope+' · состояние: '+state,
            'Ожидаемый маршрут: '+(c.expectedRoute===null?'нет':c.expectedRoute),'Маршруты BMW: '+(rows || 'пусто'),
            routes.truncated?'Список маршрутов сокращён: '+routeRows.length+' из '+routes.total+'; ожидаемый маршрут включён.':'',
            'Поколение: '+c.generation+' · позиция: '+c.elapsed+' / '+c.total+' мс',
            r.captureGeneration!==undefined && r.captureGeneration!==c.generation?'Поколение сбора после отмены: '+r.captureGeneration:'',
            s.contextChanged?'Состояние изменилось во время сбора. Снимки не объединены.':
                'Файл декодера подтверждён: '+(r.identity?r.identity.activeFD?'да':'нет':'нет данных'),
            'Это наблюдения и ответы проверок. Первопричина может оставаться неизвестной.',
            'Подтверждение владения: '+JSON.stringify(c.grant || null),
            r.operation?'Операция: '+JSON.stringify(r.operation):'',
            'Состояния приложения: '+JSON.stringify(c),
            'Автоматическая проверка (только чтение):'];
        for(const k of Object.keys(s))text.push(k+': '+JSON.stringify(s[k]));
        text.push('Последние наблюдения до ошибки (время и совпадение контекста):');
        for(const k of Object.keys(r.cached || {}))text.push(k+': '+JSON.stringify(r.cached[k]));
        if(r.seek)text.push('Перемотка: '+JSON.stringify(r.seek));
        text.push('Последовательность событий до ошибки и во время диагностики:');
        for(const e of r.trace || [])text.push(new Date(e.at).toISOString().slice(11,23)+' '+e.kind+' '+JSON.stringify(e.data));
        if(r.traceDropped)text.push('Ограничение размера: удалено событий '+r.traceDropped+'.');
        if(r.cachedDropped)text.push('Ограничение размера: удалено прежних снимков '+r.cachedDropped+'.');
        if(r.cancelled)text.push('За время диагностики началась другая операция; прежний отказ не останавливал новый ролик.');
        if(r.hudOutcome)text.push('Последнее действие выбора HUD: '+r.hudOutcome);
        text.push(r.persisted?'Журнал сохранён: log/diagnostics.jsonl':'Запись журнала не подтверждена. Отчёт доступен в памяти.');
        return text.filter(x=>x!==null && x!==undefined && x!=='').join('\n');
    }
    public(r){return {ref:r.ref,at:r.at,code:r.code,scope:r.scope,severity:r.severity,message:r.message,details:this.details(r),persisted:r.persisted===true,
        clientRef:r.operation && r.operation.clientRef || undefined};}
    list(){return Array.from(this.reports.values()).reverse().slice(0,8).map(r=>this.public(r));}
}
module.exports={Diagnostics};
