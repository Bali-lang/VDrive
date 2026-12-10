'use strict';
const fs=require('fs'),path=require('path'),cp=require('child_process');
const privilege=require('./privilege'),U=require('./util');
class Bridge {
    constructor(options){this.o=options;this.jobs=new Set();this.pending=[];this.running=0;this.uid=null;this.closed=false;}
    identity(){
        if(this.uid!==null)return this.uid;
        if(this.o.noSetuid || process.getuid()!==0)this.uid=process.getuid();
        else this.uid=privilege.pickFetchUid(Object.assign({etcDir:'/etc',oapRoot:'/var/opt/public/oap',toolRoot:'/var/opt',procDir:'/proc',mainapps:privilege.MAINAPPS},this.o));
        if(this.uid===null || (!this.o.noSetuid && this.uid===0))throw U.error('Не удалось выделить отдельный сетевой UID.','UID');
        return this.uid;
    }
    run(method,args,owner){
        if(this.closed)return Promise.reject(U.error('Приложение закрыто.','CANCELLED'));
        return new Promise((resolve,reject)=>{
            const job={method:method,args:args||{},owner:owner||'browse',resolve:resolve,reject:reject};
            if(this.pending.length>=20){
                const replace=this.priority(job)>=2?this.pending.findIndex(waiting=>this.priority(waiting)<2):-1;
                if(replace>=0)this.pending.splice(replace,1)[0].reject(U.error('Загрузка картинки отложена ради воспроизведения.','BUSY'));
                else if(this.priority(job)<2 || this.pending.length>=32){reject(U.error('Дождитесь завершения предыдущего запроса.','BUSY'));return;}
            }
            this.pending.push(job);
            // A background library transfer must yield to playback/seek. Its
            // promise still settles only after the killed worker closes.
            if(this.heavy(job) && this.priority(job)>0)this.jobs.forEach(active=>{
                if(this.heavy(active) && this.priority(active)===0 && active.cancel)active.cancel();
            });
            this.pump();
        });
    }
    heavy(job){return ['download','segment','stream','flac_prepare'].indexOf(job.method)>=0;}
    priority(job){return /^offline-|^cover-ahead-/.test(job.owner)?0:/^player(?:$|-file-)|^cover-current-/.test(job.owner)?2:1;}
    promote(owner,next){
        this.pending.forEach(job=>{if(job.owner===owner)job.owner=next;});this.jobs.forEach(job=>{if(job.owner===owner)job.owner=next;});this.pump();
    }
    pump(){
        if(this.closed)return;
        while(this.running<4 && this.pending.length){
            const activeHeavy=Array.from(this.jobs).filter(job=>this.heavy(job));
            let index=-1,priority=-1;
            this.pending.forEach((job,i)=>{
                if(activeHeavy.length && this.heavy(job) && !(job.method==='stream' && activeHeavy.length<2 && activeHeavy.every(active=>active.method==='stream')))return;
                // Skip a non-audio candidate that cannot use the reserved slot;
                // a stream behind it may still be eligible at the same priority.
                if(this.running>=3 && !this.heavy(job) && !activeHeavy.some(active=>this.priority(active)>=2))return;
                const next=this.priority(job);if(next>priority){priority=next;index=i;}
            });
            if(index<0)return;
            // Keep a worker slot free for an urgent stream/seek. Slow cover
            // or catalogue requests must not occupy the entire process pool.
            const job=this.pending.splice(index,1)[0];this.jobs.add(job);this.running++;
            this.spawn(job);
        }
    }
    spawn(job){
        let done=false,timer,text='',terminationError=null;
        const finish=(error,value)=>{
            if(done)return;done=true;clearTimeout(timer);this.jobs.delete(job);this.running--;
            if(error)job.reject(error);else job.resolve(value);this.pump();
        };
        try{
            const uid=this.identity(), opts={stdio:['pipe','pipe','ignore'],cwd:'/',env:{}};
            if(process.getuid()===0 && !this.o.noSetuid){opts.uid=uid;opts.gid=uid;}
            const child=job.child=cp.spawn(this.o.python||'/var/opt/mgu-python/current/bin/python3',['-I',path.join(__dirname,'backend.py')],opts);
            // Reject only after close: callers may then remove the cancelled
            // generation without racing a worker's atomic file publication.
            const stop=error=>{if(done || terminationError)return;terminationError=error;child.kill('SIGKILL');};
            job.cancel=()=>stop(U.error('Запрос отменён.','CANCELLED'));
            timer=setTimeout(()=>stop(U.error('Подготовка трека заняла слишком много времени.','TIMEOUT')),['download','stream','flac_prepare'].indexOf(job.method)>=0?150000:35000);
            child.stdout.setEncoding('utf8');
            child.stdout.on('data',part=>{if(terminationError)return;text+=part;if(text.length>4*1024*1024)stop(U.error('Ответ сервера слишком большой.','RESPONSE'));});
            child.on('error',()=>finish(U.error('Не удалось запустить сетевую службу.','RUNTIME')));
            child.on('close',()=>{
                if(done)return;
                if(terminationError){finish(terminationError);return;}
                try{const value=JSON.parse(text);if(!value.ok)finish(U.error(value.error||'Ошибка Яндекс Музыки.',value.code));else finish(null,value.result);}
                catch(e){finish(U.error('Сетевая служба вернула некорректный ответ.','RUNTIME'));}
            });
            child.stdin.on('error',()=>{});
            child.stdin.end(JSON.stringify(Object.assign({},job.args,{method:job.method})));
        }catch(e){finish(e);}
    }
    cancel(owner){
        this.pending=this.pending.filter(job=>{if(job.owner!==owner)return true;job.reject(U.error('Запрос отменён.','CANCELLED'));return false;});
        Array.from(this.jobs).forEach(job=>{if(job.owner===owner && job.cancel)job.cancel();});
    }
    close(){this.closed=true;const owners=new Set(this.pending.map(j=>j.owner));this.jobs.forEach(j=>owners.add(j.owner));owners.forEach(owner=>this.cancel(owner));}
}
module.exports={Bridge:Bridge};
