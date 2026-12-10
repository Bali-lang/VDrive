'use strict';
// Persistent automatic cache, independent of manual/offline downloads.
const fs=require('fs'),path=require('path'),crypto=require('crypto'),cp=require('child_process');
const U=require('./util'),normalize=require('./offline');
const MIB=1048576,MAX_TRACK=256*MIB,RESERVE=512*MIB;
const ID=/^[0-9]{1,24}$/,FILE=/^([0-9]{1,24})-(nq|lossless)\.audio$/;
function stat(file){try{return fs.lstatSync(file);}catch(e){if(e.code!=='ENOENT')throw e;return null;}}
function copy(from,to){
    try{fs.linkSync(from,to);return Promise.resolve(true);}
    catch(e){if(['EXDEV','EPERM','EACCES','ENOTSUP','EOPNOTSUPP','ENOSYS','EMLINK'].indexOf(e.code)<0)return Promise.reject(e);}
    return new Promise((resolve,reject)=>fs.copyFile(from,to,fs.constants.COPYFILE_EXCL,e=>e?reject(e):resolve(false)));
}
class WarmCache{
    constructor(o){
        this.o=o;this.base=path.join(o.root,'warm-cache');this.limit=o.limitBytes===undefined?1024*MIB:o.limitBytes;
        this.current=null;this.closed=false;this.revision=0;this.copies=new Set();U.mkdir(this.base,0o700);fs.chmodSync(this.base,0o700);
        fs.readdirSync(this.base).filter(n=>/^[a-f0-9]{64}$/.test(n)).forEach(n=>{
            const dir=path.join(this.base,n),st=stat(dir);if(!st||!st.isDirectory())return;
            fs.readdirSync(dir).filter(f=>/^[0-9]{1,24}-(nq|lossless)\.audio\.tmp-[a-f0-9]{16}$/.test(f)).forEach(f=>U.remove(path.join(dir,f)));
        });
        this.trim();
    }
    scope(){const a=this.o.account();return a.connected&&ID.test(String(a.uid))?String(a.uid)+':'+String(a.serial||0):null;}
    account(){
        const scope=this.scope();if(!scope){this.current=null;return null;}
        if(this.current&&this.current.scope===scope)return this.current;
        const uid=scope.split(':')[0],key=crypto.createHash('sha256').update(uid).digest('hex'),dir=path.join(this.base,key);
        U.mkdir(dir,0o700);fs.chmodSync(dir,0o700);
        const saved=U.read(path.join(dir,'index.json'),{}),s={scope,dir,rows:new Map(),pages:{}};
        (Array.isArray(saved.rows)?saved.rows:[]).slice(0,4096).forEach(raw=>{
            try{
                if(!ID.test(String(raw.id))||['nq','lossless'].indexOf(raw.quality)<0)return;
                const row={id:String(raw.id),quality:raw.quality,bytes:Number(raw.bytes),source:normalize.sourceInfo(raw.source,raw.quality),
                    durationMs:Math.max(0,Math.min(86400000,Number(raw.durationMs)||0)),item:normalize.catalog(raw.item)};
                const file=path.join(dir,row.id+'-'+row.quality+'.audio'),st=stat(file);
                if(st&&st.isFile()&&st.size===row.bytes&&st.size>0&&st.size<=MAX_TRACK)s.rows.set(row.id+'-'+row.quality,row);
            }catch(e){/* Ignore damaged optional cache entries. */}
        });
        Object.keys(saved.pages||{}).slice(0,20).forEach(key=>{
            const page=saved.pages[key];if(!/^\d{1,2}$/.test(key)||!page||!Array.isArray(page.items))return;
            s.pages[key]={section:'liked',title:'Мне нравится',page:Number(key),more:page.more===true,
                items:page.items.slice(0,30).map(normalize.catalog).filter(Boolean)};
        });
        this.current=s;return s;
    }
    save(s){U.write(path.join(s.dir,'index.json'),{version:1,rows:Array.from(s.rows.values()),pages:s.pages},0o600);}
    files(){
        const rows=[];
        fs.readdirSync(this.base).filter(n=>/^[a-f0-9]{64}$/.test(n)).forEach(name=>{
            const dir=path.join(this.base,name),ds=stat(dir);if(!ds||!ds.isDirectory())return;
            fs.readdirSync(dir).filter(n=>FILE.test(n)).forEach(name=>{const file=path.join(dir,name),st=stat(file);if(st&&st.isFile())rows.push({file,bytes:st.size,at:st.mtime.getTime()});});
        });
        return rows.sort((a,b)=>a.at-b.at);
    }
    bytes(){return this.files().reduce((sum,row)=>sum+row.bytes,0);}
    trim(extra){
        const files=this.files(),cap=Math.max(0,this.limit-(extra||0));let bytes=files.reduce((n,row)=>n+row.bytes,0);
        for(const row of files){if(bytes<=cap)break;U.remove(row.file);bytes-=row.bytes;}
        if(this.current){
            this.current.rows.forEach((row,key)=>{if(!stat(path.join(this.current.dir,key+'.audio')))this.current.rows.delete(key);});
            this.save(this.current);
        }
        return bytes;
    }
    async spaceFor(bytes){
        this.trim();
        const free=await new Promise(resolve=>{
            if(this.o.freeBytes)return Promise.resolve(this.o.freeBytes()).then(resolve,()=>resolve(null));
            cp.execFile(this.o.python||'/var/opt/mgu-python/current/bin/python3',['-I','-c',
                'import os,sys;s=os.statvfs(sys.argv[1]);print(s.f_bavail*s.f_frsize)',this.o.root],
                {env:{},timeout:3000,maxBuffer:128},(e,out)=>resolve(!e&&/^\d+\s*$/.test(out)?Number(out):null));
        });
        if(free===null||free>=RESERVE+bytes)return true;
        let need=RESERVE+bytes-free;
        for(const row of this.files()){U.remove(row.file);need-=row.bytes;if(need<=0)break;}
        this.trim();return need<=0;
    }
    has(id,quality){const s=this.account(),row=s&&s.rows.get(id+'-'+quality),st=row&&stat(path.join(s.dir,id+'-'+quality+'.audio'));return !!(st&&st.isFile()&&st.size===row.bytes);}
    hasAny(id){return this.has(id,'lossless')||this.has(id,'nq');}
    browse(page){const s=this.account(),value=s&&s.pages[String(page)];return value?Object.assign({},value,{cached:true,items:value.items.map(i=>Object.assign({},i))}):null;}
    catalogue(page,result){
        const s=this.account();if(!s||page<0||page>=20||!result||!Array.isArray(result.items))return;
        s.pages[String(page)]={section:'liked',title:'Мне нравится',page,more:result.more===true,items:result.items.slice(0,30).map(normalize.catalog).filter(Boolean)};this.save(s);
    }
    candidates(quality){
        const s=this.account(),page=s&&s.pages['0'];
        return page?page.items.slice(0,6).filter(item=>item.available!==false&&!this.has(item.id,quality)):[];
    }
    safeTarget(file){
        const base=path.resolve(this.o.cacheDir),target=path.resolve(file),rel=path.relative(base,target);
        if(!rel||rel==='..'||rel.indexOf('..'+path.sep)===0||path.isAbsolute(rel))throw U.error('Некорректный путь быстрого кэша.','STORAGE');
        return target;
    }
    async remember(id,quality,file,value,item){
        const s=this.account(),revision=this.revision;
        if(!s||this.closed||!ID.test(String(id))||['nq','lossless'].indexOf(quality)<0)return;
        file=this.safeTarget(file);const source=normalize.sourceInfo(value.source,quality),st=stat(file);
        if(!st||!st.isFile()||st.size<=0||st.size>(source.codec==='flac'?MAX_TRACK:64*MIB)||st.size!==value.bytes)return;
        const key=id+'-'+quality,target=path.join(s.dir,key+'.audio'),temp=target+'.tmp-'+crypto.randomBytes(8).toString('hex');
        const job=copy(file,temp);this.copies.add(job);
        try{
            const linked=await job;
            const pinned=stat(temp);
            if(this.closed||this.scope()!==s.scope||revision!==this.revision||!pinned||!pinned.isFile()||pinned.size!==st.size)return;
            if(linked&&(pinned.dev!==st.dev||pinned.ino!==st.ino))return;
            if(process.getuid()===0)fs.chownSync(temp,0,0);fs.chmodSync(temp,0o644);
            fs.renameSync(temp,target);const now=new Date();fs.utimesSync(target,now,now);
            s.rows.set(key,{id:String(id),quality,bytes:st.size,source,durationMs:Number(value.durationMs)||0,item:normalize.catalog(item)});
            this.save(s);this.trim();
        }finally{this.copies.delete(job);U.remove(temp);}
    }
    async materialize(id,quality,file,allowOther){
        const s=this.account(),revision=this.revision;
        if(s&&!s.rows.has(id+'-'+quality)&&allowOther)quality=s.rows.has(id+'-lossless')?'lossless':'nq';
        const key=id+'-'+quality,row=s&&s.rows.get(key);
        if(!row||this.closed)return null;
        const master=path.join(s.dir,key+'.audio'),st=stat(master);if(!st||!st.isFile()||st.size!==row.bytes){s.rows.delete(key);return null;}
        file=this.safeTarget(file);const temp=file+'.warm-'+crypto.randomBytes(8).toString('hex');
        const job=copy(master,temp);this.copies.add(job);
        try{
            const linked=await job,current=stat(temp);
            if(this.closed||this.scope()!==s.scope||revision!==this.revision||!current||!current.isFile()||current.size!==st.size)return null;
            if(linked&&(current.dev!==st.dev||current.ino!==st.ino))return null;
            fs.renameSync(temp,file);const now=new Date();try{fs.utimesSync(master,now,now);}catch(e){}
            return {path:file,bytes:row.bytes,durationMs:row.durationMs,source:Object.assign({},row.source),cached:true};
        }finally{this.copies.delete(job);U.remove(temp);}
    }
    discard(id,quality){const s=this.account();if(!s)return;const key=id+'-'+quality;U.remove(path.join(s.dir,key+'.audio'));s.rows.delete(key);this.save(s);}
    clear(){this.revision++;this.files().forEach(row=>U.remove(row.file));if(this.current){this.current.rows.clear();this.save(this.current);}}
    close(){this.closed=true;this.revision++;return Promise.all(Array.from(this.copies,p=>p.catch(()=>{})));}
}
module.exports={WarmCache};
