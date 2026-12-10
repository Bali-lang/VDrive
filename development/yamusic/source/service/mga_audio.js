'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// Cooperative ownership of the shared BMW player. This does not grant BMW focus.
const fs=require('fs'),path=require('path'),net=require('net'),crypto=require('crypto'),spawn=require('child_process').spawn;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const error=(message,code)=>Object.assign(new Error(message),{code:code||'AUDIO_BUSY',unownedRoute:true});
const dead=row=>[4,'CS_DISCONNECTED'].indexOf(row.connectionState)>=0;
const active=rows=>rows.filter(r=>r&&r.sourceID===1046&&!dead(r));
function identity(pid){
    try{const text=fs.readFileSync('/proc/'+pid+'/stat','utf8'),tail=text.slice(text.lastIndexOf(')')+2).split(' ');
        return {pid:Number(pid),pstart:tail[19],boot:fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim()};}
    catch(e){return null;}
}
class AudioChannel{
    constructor(options){
        this.o=Object.assign({directory:'/run/mga-audio',python:'/var/opt/mgu-python/current/bin/python3',lockMs:10000,ackMs:8000,transactionMs:20000},options);
        this.o.python=this.o.python||'/var/opt/mgu-python/current/bin/python3';
        this.app=this.o.app;this.session=crypto.randomBytes(16).toString('hex');this.epoch=0;
        this.self=identity(process.pid);this.sock=path.join(this.o.directory,this.app+'-'+this.session+'.sock');
        this.ownerFile=path.join(this.o.directory,'owner.json');this.uncertainFile=path.join(this.o.directory,'uncertain.json');
        this.pending=new Set();this.jobs=new Set();this.serial=Promise.resolve();this.suspended=false;this.releasing=false;this.closed=false;
        this.wrapped=new WeakSet();this.intent=null;this.receipt=null;this.scope=null;this.adapter=null;
    }
    bind(adapter){this.adapter=adapter;return this;}
    valid(epoch){return !this.closed&&epoch===this.epoch;}
    userIntent(current,onlyEmpty){this.intent={epoch:this.epoch,current:current||(()=>true),used:false,onlyEmpty:!!onlyEmpty};this.suspended=false;}
    explicit(){return !!(this.intent&&!this.intent.used&&this.valid(this.intent.epoch)&&this.intent.current());}
    migrateIntent(current){if(this.explicit())this.userIntent(current);}
    check(current){if(!current())throw error('Запуск отменён.','CANCELLED');}
    directory(){
        try{fs.mkdirSync(this.o.directory,0o700);}catch(e){if(e.code!=='EEXIST')throw e;}
        const st=fs.lstatSync(this.o.directory);
        if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o077))throw error('Недоступен реестр аудиоканала.','AUDIO_REGISTRY');
    }
    read(file){
        let fd;
        try{fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);const s=fs.fstatSync(fd);
            if(!s.isFile()||s.uid!==process.getuid()||s.size>16384)throw error('Повреждён реестр аудиоканала.','AUDIO_REGISTRY');
            return JSON.parse(fs.readFileSync(fd,'utf8'));}
        catch(e){if(e.code==='ENOENT')return null;throw e;}finally{if(fd!==undefined)fs.closeSync(fd);}
    }
    write(file,value){
        const tmp=file+'.'+this.session+'.'+crypto.randomBytes(6).toString('hex');
        const fd=fs.openSync(tmp,'wx',0o600);
        try{fs.writeFileSync(fd,JSON.stringify(value)+'\n');}finally{fs.closeSync(fd);}
        try{fs.renameSync(tmp,file);}finally{try{fs.unlinkSync(tmp);}catch(e){}}
    }
    same(a,b){return !!(a&&b&&a.session_id===b.session_id&&a.epoch===b.epoch&&a.app===b.app);}
    live(owner){
        if(!owner||owner.v!==1||typeof owner.session_id!=='string'||!Number.isInteger(owner.epoch)||
            !Number.isInteger(owner.pid)||typeof owner.pstart!=='string'||typeof owner.ctl!=='string'||
            path.dirname(owner.ctl)!==this.o.directory||!/^[-a-z0-9]+\.sock$/.test(path.basename(owner.ctl)))return false;
        const now=identity(owner.pid);return !!(now&&now.pstart===owner.pstart&&now.boot===owner.boot);
    }
    lock(name,current){
        this.directory();
        return new Promise((resolve,reject)=>{
            const child=spawn(this.o.python,['-I',path.join(__dirname,'audio_lock.py'),path.join(this.o.directory,name),String(this.o.lockMs/1000)],{stdio:['pipe','pipe','pipe']});
            let ready=false,finished=false,text='';
            const finish=e=>{if(finished)return;finished=true;clearInterval(poll);clearTimeout(timer);if(!ready){child.stdin.destroy();child.kill();reject(e);}};
            const poll=setInterval(()=>{if(!current())finish(error('Запуск отменён.','CANCELLED'));},25);
            const timer=setTimeout(()=>finish(error('Аудиоканал занят.')),this.o.lockMs+1000);
            child.stderr.resume();child.stdin.on('error',()=>{});
            child.once('error',()=>finish(error('Не удалось заблокировать аудиоканал.','AUDIO_LOCK')));
            child.once('exit',()=>{if(!ready)finish(error('Аудиоканал занят.'));});
            child.stdout.on('data',data=>{
                text+=data.toString();if(ready||text.indexOf('locked\n')<0)return;
                if(!current()){finish(error('Запуск отменён.','CANCELLED'));return;}
                ready=true;finished=true;clearInterval(poll);clearTimeout(timer);
                let released=false;
                resolve(async()=>{if(released)return;released=true;const gone=new Promise(r=>child.once('exit',r));
                    if(child.exitCode!==null||child.signalCode)return;child.stdin.end();await gone;});
            });
        });
    }
    async registry(task,current){const unlock=await this.lock('owner.lock',current||(()=>!this.closed));try{return await task();}finally{await unlock();}}
    async clear(owner){await this.registry(()=>{if(this.same(this.read(this.ownerFile),owner))fs.unlinkSync(this.ownerFile);});}
    async commit(receipt,current){
        this.check(current);const row=Object.assign({v:1,app:this.app,session_id:this.session,ctl:this.sock,conn:receipt.id,epoch:this.epoch,ts:Date.now()},this.self);
        await this.registry(()=>{this.check(current);this.write(this.ownerFile,row);},current);this.check(current);
        this.receipt=Object.assign({},receipt,{owner:row});if(this.intent)this.intent.used=true;
    }
    async start(){
        if(this.starting)return this.starting;if(this.server)return;this.directory();
        this.server=net.createServer(socket=>{
            let text='',seen=false;socket.setTimeout(this.o.ackMs+3000,()=>socket.destroy());socket.on('error',()=>{});
            socket.on('data',data=>{if(seen)return;text+=data.toString();if(text.length>8192){seen=true;socket.destroy();return;}
                const at=text.indexOf('\n');if(at<0)return;seen=true;let request;
                try{request=JSON.parse(text.slice(0,at));}catch(e){socket.destroy();return;}
                const reply=value=>{if(!socket.destroyed)socket.write(JSON.stringify(Object.assign({handoff_id:request.handoff_id},value))+'\n');};
                this.releaseRequest(request,reply).catch(()=>reply({released:false,reason:'release_failed'})).then(()=>socket.end());
            });
        });
        this.starting=new Promise((resolve,reject)=>{this.server.once('error',reject);this.server.listen(this.sock,()=>{fs.chmodSync(this.sock,0o600);resolve();});});
        await this.starting;
    }
    request(owner,current){
        return new Promise((resolve,reject)=>{
            const handoff=crypto.randomBytes(16).toString('hex'),socket=net.connect(owner.ctl);let text='',done=false;
            const end=(e,value)=>{if(done)return;done=true;clearTimeout(timer);clearInterval(poll);socket.destroy();e?reject(e):resolve(value);};
            const timer=setTimeout(()=>end(error('Другое приложение не подтвердило освобождение звука.')),this.o.ackMs);
            const poll=setInterval(()=>{if(!current())end(error('Запуск отменён.','CANCELLED'));},25);
            socket.once('connect',()=>{if(!current())return end(error('Запуск отменён.','CANCELLED'));
                socket.write(JSON.stringify({v:1,cmd:'release_audio',handoff_id:handoff,from:this.app,session_id:owner.session_id,epoch:owner.epoch})+'\n');});
            socket.on('error',()=>end(error('Владелец аудиоканала недоступен.')));
            socket.on('close',()=>{if(!done)end(error('Передача аудиоканала не подтверждена.'));});
            socket.on('data',data=>{text+=data.toString();if(text.length>16384)return end(error('Некорректный ответ владельца.'));
                let at;while((at=text.indexOf('\n'))>=0){let msg;try{msg=JSON.parse(text.slice(0,at));}catch(e){return end(error('Некорректный ответ владельца.'));}text=text.slice(at+1);
                    if(msg.handoff_id!==handoff)continue;
                    if(msg.released===true)return end();
                    if(msg.released===false&&msg.reason==='not_owner')return end(null,'not_owner');
                    if(msg.released===false)return end(error('Приложение не освободило аудиоканал: '+String(msg.reason||'busy').slice(0,40)));}
            });
        });
    }
    async drain(){while(this.pending.size)await Promise.all(Array.from(this.pending).map(p=>p.catch(()=>{})));}
    async releaseRequest(req,reply){
        if(!req||req.v!==1||req.cmd!=='release_audio'||typeof req.handoff_id!=='string'||req.handoff_id.length>100)return reply({released:false,reason:'bad_request'});
        const owner=await this.registry(()=>this.read(this.ownerFile));
        if(this.releasing||!owner||owner.session_id!==this.session||req.session_id!==this.session||req.epoch!==owner.epoch)return reply({released:false,reason:'not_owner'});
        const opening=this.jobs.size>0;
        if(!opening&&!await this.adapter.owns()){
            this.lost('handoff ownership changed');await this.clear(owner);
            return reply({released:false,reason:'not_owner'});
        }
        reply({accepted:true});this.releasing=true;this.epoch++;this.intent=null;
        try{
            await this.adapter.release({opening});await Promise.all(Array.from(this.jobs).map(p=>p.catch(()=>{})));await this.drain();
            const end=Date.now()+this.o.ackMs;
            while(Date.now()<end){
                const state=await this.adapter.snapshot();
                if(!state.rows.some(r=>r.mainConnectionID===owner.conn&&!dead(r))){
                    if(this.read(this.uncertainFile))return reply({released:false,reason:'uncertain'});
                    if(this.adapter.released)this.adapter.released();
                    await this.drain();
                    const last=await this.adapter.snapshot();
                    if(this.read(this.uncertainFile)||last.rows.some(r=>r.mainConnectionID===owner.conn&&!dead(r)))return reply({released:false,reason:'uncertain'});
                    await this.clear(owner);this.receipt=null;this.suspended=true;
                    return reply({released:true});
                }
                await sleep(50);
            }
            reply({released:false,reason:'route_not_released'});
        }finally{this.releasing=false;}
    }
    lost(reason){
        if(this.suspended||this.closed)return;this.epoch++;this.suspended=true;this.intent=null;
        const old=this.receipt;this.receipt=null;
        if(this.adapter)this.adapter.lost(reason);
        if(old)this.clear(old.owner).catch(()=>{});
    }
    wrap(proxy){
        if(!proxy||this.wrapped.has(proxy))return proxy;this.wrapped.add(proxy);
        ['callMethod','callWhen','setValue','setWhen'].forEach(key=>{
            if(typeof proxy[key]!=='function')return;const original=proxy[key].bind(proxy);
            proxy[key]=(...callArgs)=>{
                let [name,args,timeout,current]=callArgs;
                const mutation=key==='setValue'||key==='setWhen'||!/^get|^list|^is/.test(name),opening=name==='connect'||name==='playFile',scope=this.scope;
                if(mutation&&(this.suspended&&!this.releasing||opening&&(!scope||!scope.current()||this.releasing||name==='connect'&&!scope.connect)))return Promise.reject(error('Аудиоканал передан другому приложению.','CANCELLED'));
                if((key==='callWhen'||key==='setWhen')&&opening){const before=current;current=()=>scope.current()&&(!before||before());callArgs[3]=current;}
                let promise;try{promise=Promise.resolve(original.apply(null,callArgs));}catch(e){return Promise.reject(e);}
                if(!mutation)return promise;
                const tracked=promise.catch(e=>{
                    if(e.code!=='CANCELLED'&&(['connect','disconnect','playFile','sendButtonEvent','setTime'].indexOf(name)>=0||/timed.?out|timeout/i.test(e.message||''))){
                        this.directory();this.write(this.uncertainFile,{v:1,app:this.app,session_id:this.session,method:name,ts:Date.now()});
                    }
                    throw e;
                });
                this.pending.add(tracked);tracked.then(()=>this.pending.delete(tracked),()=>this.pending.delete(tracked));return tracked;
            };
        });
        if(typeof proxy.playFile==='function'){
            const original=proxy.playFile.bind(proxy);
            proxy.playFile=(file,current,dispatch)=>{
                const scope=this.scope;
                if(!scope||!scope.current()||this.releasing||this.suspended)return Promise.reject(error('Запуск отменён.','CANCELLED'));
                const allowed=()=>scope.current()&&(!current||current());
                const promise=Promise.resolve().then(()=>{this.check(allowed);return original(file,allowed,dispatch);}).catch(e=>{
                    if(e.code!=='CANCELLED'){this.directory();this.write(this.uncertainFile,{v:1,app:this.app,session_id:this.session,method:'playFile',ts:Date.now()});}
                    throw e;
                });
                this.pending.add(promise);promise.then(()=>this.pending.delete(promise),()=>this.pending.delete(promise));return promise;
            };
        }
        return proxy;
    }
    open(options,action){
        const epoch=this.epoch,base=options.current||(()=>true),current=()=>this.valid(epoch)&&base()&&!this.releasing&&!this.suspended;
        const task=async()=>{
            this.check(current);await this.start();this.check(current);
            if(this.read(this.uncertainFile))throw error('BMW не подтвердила исход прежней аудиокоманды.','AUDIO_UNCERTAIN');
            const own=await this.adapter.owns();this.check(current);
            if(!options.connect&&!own)throw error('Прежний маршрут больше не принадлежит приложению.','AUDIO_REACQUIRE');
            let unlock=null;
            if(options.connect){
                if(!own&&!this.explicit())throw error('Для получения аудиоканала нажмите Play.','AUDIO_INTENT');
                unlock=await this.lock('handoff.lock',current);
            }
            const deadline=Date.now()+this.o.transactionMs,allowed=()=>current()&&Date.now()<deadline;
            try{
                this.check(allowed);
                if(options.connect){
                    const owner=await this.registry(()=>this.read(this.ownerFile),allowed);this.check(allowed);
                    if(owner&&owner.session_id!==this.session){
                        if(this.intent&&this.intent.onlyEmpty)throw error('Аудиоканал уже передан другому приложению.');
                        if(this.live(owner)){
                            const outcome=await this.request(owner,allowed);
                            if(outcome==='not_owner')await this.clear(owner);
                        }else await this.clear(owner);
                        this.check(allowed);
                    }
                    const state=await this.adapter.snapshot();this.check(allowed);
                    if(active(state.rows).length){
                        const stillOwn=await this.adapter.owns();this.check(allowed);
                        if(this.intent&&this.intent.onlyEmpty&&!stillOwn||!stillOwn&&!await this.adapter.adoptable(state,allowed))throw error('Аудиоканал занят другим приложением.');
                    }
                }
                // Retries of this same user action may use an empty channel,
                // but cannot later hand off a new owner's intervening session.
                if(this.intent)this.intent.onlyEmpty=true;
                this.scope={epoch,file:options.file,current:allowed,connect:!!options.connect};
                const result=await action(allowed);this.check(allowed);
                const receipt=await options.confirm(allowed);this.check(allowed);
                if(!receipt)throw error('BMW не подтвердила наш файл на аудиомаршруте.','AUDIO_CONFIRM');
                await this.commit(receipt,allowed);return result;
            }catch(e){
                // Roll back our failed acquisition before releasing the process
                // lock. A later caller must never race a delayed disconnect.
                if(this.scope&&options.connect&&!this.releasing&&!this.suspended&&this.adapter.rollback){
                    try{await this.adapter.rollback();}catch(rollback){this.directory();if(!this.read(this.uncertainFile))this.write(this.uncertainFile,{v:1,app:this.app,session_id:this.session,method:'rollback',ts:Date.now()});}
                }
                throw e;
            }finally{this.scope=null;await this.drain();if(unlock)await unlock();}
        };
        const promise=this.serial.then(task);this.serial=promise.catch(()=>{});this.jobs.add(promise);
        promise.then(()=>this.jobs.delete(promise),()=>this.jobs.delete(promise));return promise;
    }
    async reconcile(){
        if(!this.receipt||this.releasing)return;const receipt=this.receipt;
        const state=await this.adapter.snapshot();if(this.receipt!==receipt||this.releasing)return;
        if(!state.rows.some(r=>r.mainConnectionID===receipt.id&&!dead(r))){await this.clear(receipt.owner);if(this.receipt===receipt)this.receipt=null;}
    }
    async close(){this.closed=true;this.epoch++;if(this.server)await new Promise(r=>this.server.close(r));try{fs.unlinkSync(this.sock);}catch(e){};}
}
module.exports={AudioChannel,identity,active,error};
