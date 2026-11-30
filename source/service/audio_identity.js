'use strict';
const fs=require('fs'), path=require('path');
const unwrap=(v,k)=>v && Object.prototype.hasOwnProperty.call(v,k)?v[k]:v;
const validMarker=m=>typeof m==='string' && /^VK-Ride-[a-f0-9]{32}$/.test(m);
function provesFile(meta,h){
    if(!Array.isArray(meta))return false;
    let matched=false;
    for(const row of meta){
        const value=row && row.value && row.value.stringValue;
        if(typeof value!=='string' || !value)continue;
        if(row.key===16 || row.key==='FILE_NAME'){
            if(value!==h.file && value!=='file://'+h.file)return false;
            matched=true;
        }else if((row.key===42 || row.key==='DESCRIPTION') && validMarker(h.marker) && validMarker(value)){
            if(value!==h.marker)return false;
            matched=true;
        }
    }
    return matched;
}
function inCache(file,cache){
    if(!cache || !file || !path.isAbsolute(cache))return false;
    const rel=path.relative(cache,file);
    return file===path.join(cache,rel) && (/^\.native-vk\/[a-f0-9]{32}\.m4a$/.test(rel) || /^(?:[A-Za-z0-9_-]{11}|vod-seek-[A-Za-z0-9]{6})\/audio(?:\.head)?\.m4a$/.test(rel) ||
        /^live-[A-Za-z0-9]{6}\/(?:index\.m3u8|w(?:0|[1-9][0-9]*)\/audio\.m4a)$/.test(rel));
}
let engine=null;
function fileStamp(file){
    try{
        if(fs.realpathSync(file)!==file)return null;
        const stat=fs.statSync(file);
        return stat.isFile() && Number.isSafeInteger(stat.ino) && Number.isSafeInteger(stat.dev)?
            {file:file,dev:stat.dev,ino:stat.ino}:null;
    }catch(e){return null;}
}
// A published pin is named by the daemon inside its write-protected directory.
function deletedPinStamp(file,cache){
    if(!inCache(file,cache) || path.dirname(file)!==path.join(cache,'.native-vk'))return null;
    try{
        const dir=path.dirname(file),st=fs.lstatSync(dir);
        if(fs.realpathSync(dir)!==dir || !st.isDirectory() || st.uid!==process.getuid() || (st.mode&0o022))return null;
        try{fs.lstatSync(file);return null;}catch(e){if(e.code!=='ENOENT')return null;}
        return deletedPlaybackStamp(file);
    }catch(e){return null;}
}
// Physical observation for an explicit foreground replacement, never an ownership proof.
function deletedPlaybackStamp(file,withDescriptor){
    try{
        if(!path.isAbsolute(file))return null;
        try{fs.lstatSync(file);return null;}catch(e){if(e.code!=='ENOENT')return null;}
        const engines=fs.readdirSync('/proc').filter(p=>{
            try{return /^\d+$/.test(p) && fs.readFileSync('/proc/'+p+'/comm','utf8').trim()==='mediaengine';}
            catch(e){return false;}
        });
        if(engines.length!==1)return null;
        const root='/proc/'+engines[0]+'/fd/';
        const fds=fs.readdirSync(root).filter(n=>fs.readlinkSync(root+n)===file+' (deleted)');
        if(fds.length!==1)return null;
        const fd=root+fds[0],held=fs.statSync(fd);
        if(!held.isFile() || held.nlink!==0 || !Number.isSafeInteger(held.dev) ||
                !Number.isSafeInteger(held.ino) || fs.readlinkSync(fd)!==file+' (deleted)')return null;
        const stamp={file,dev:held.dev,ino:held.ino};
        if(withDescriptor)stamp.descriptor=fd;
        return stamp;
    }catch(e){return null;}
}
// Our producer appends udta to moov after the sample tables. For a long AAC
// file that metadata is megabytes away from either end of the whole file.
function controlMarker(fd,size){
    if(!Number.isSafeInteger(size) || size<8)return null;
    function scan(start,end){
        const count=Math.min(262144,end-start);
        if(count<=0)return null;
        const buf=Buffer.alloc(count),got=fs.readSync(fd,buf,0,count,end-count);
        const match=buf.toString('latin1',0,got).match(/VK-Ride-[a-f0-9]{32}(?![a-f0-9])/);
        return match?match[0]:null;
    }
    const edge=scan(0,Math.min(size,262144)) || scan(Math.max(0,size-262144),size);
    if(edge)return edge;
    const header=Buffer.alloc(16);
    for(let at=0,n=0;at+8<=size && n<64;n++){
        const got=fs.readSync(fd,header,0,Math.min(16,size-at),at);
        if(got<8)return null;
        let length=header.readUInt32BE(0),bytes=8;
        if(length===1){
            if(got<16)return null;
            length=header.readUInt32BE(8)*4294967296+header.readUInt32BE(12);bytes=16;
        }else if(length===0)length=size-at;
        if(!Number.isSafeInteger(length) || length<bytes || length>size-at)return null;
        if(header.toString('ascii',4,8)==='moov')return scan(at+bytes,at+length);
        at+=length;
    }
    return null;
}
function deletedControlMarker(stamp){
    if(!stamp || !/^\/proc\/\d+\/fd\/\d+$/.test(stamp.descriptor || ''))return null;
    let fd;
    try{
        const target=stamp.file+' (deleted)';
        if(fs.readlinkSync(stamp.descriptor)!==target)return null;
        fd=fs.openSync(stamp.descriptor,fs.constants.O_RDONLY);
        const st=fs.fstatSync(fd);
        if(!st.isFile() || st.nlink!==0 || st.dev!==stamp.dev || st.ino!==stamp.ino ||
                fs.readlinkSync(stamp.descriptor)!==target)return null;
        return controlMarker(fd,st.size);
    }catch(e){return null;}
    finally{if(fd!==undefined)fs.closeSync(fd);}
}
function engineHasFile(file,opened){
    const isEngine=p=>{try{return fs.readFileSync('/proc/'+p+'/comm','utf8').trim()==='mediaengine';}catch(e){return false;}};
    try {
        if(!engine || !isEngine(engine)){
            const pids=fs.readdirSync('/proc').filter(p=>/^\d+$/.test(p) && isEngine(p));
            if(pids.length!==1)return false;
            engine=pids[0];
        }
        const st=opened && opened.file===file?opened:fileStamp(file);
        if(!st)return false;
        const root='/proc/'+engine+'/fd/';
        return fs.readdirSync(root).some(n=>{
            try{
                const target=fs.readlinkSync(root+n);
                if(target!==file && !(opened===st && target===file+' (deleted)'))return false;
                const fd=fs.statSync(root+n);
                return st.dev===fd.dev && st.ino===fd.ino;
            }catch(e){return false;}
        });
    }catch(e){return false;}
}
// Garbage collection requires a complete view of every running decoder. A
// permission error is uncertainty; a disappearing descriptor is already free.
function engineReleased(file){
    try{
        const target=fs.lstatSync(file);
        for(const n of fs.readdirSync('/proc').filter(n=>/^\d+$/.test(n))){
            const proc='/proc/'+n;
            let name;
            try{name=fs.readFileSync(proc+'/comm','utf8').trim();}catch(e){if(e.code==='ENOENT')continue;throw e;}
            if(name!=='mediaengine')continue;
            for(const fd of fs.readdirSync(proc+'/fd')){
                try{const held=fs.statSync(proc+'/fd/'+fd);if(held.dev===target.dev && held.ino===target.ino)return false;}
                catch(e){if(e.code!=='ENOENT')throw e;}
            }
        }
        return true;
    }catch(e){return false;}
}
function exactPath(rows,file){
    return Array.isArray(rows) && rows.some(r=>r && (r.name===file || r.name==='file://'+file));
}
function conflictsPath(rows,files){
    return Array.isArray(rows) && rows.some(r=>{
        if(!r || typeof r.name!=='string')return false;
        const name=r.name.replace(/^file:\/\//,'');
        const media=(path.isAbsolute(name) || /^https?:\/\//i.test(name)) &&
            /\.(?:m4a|m4b|m3u8?|mp[234]|aac|ogg|oga|opus|wav|flac|webm|mkv|mov|avi|wma|asf|ts)(?:$|[?#])/i.test(name);
        return media && !files.some(f=>exactPath([r],f.file));
    });
}
async function activePath(h,state,paths){
    if(!inCache(h.file,h.cacheDir) || !['PLAYER_STATE_PLAY','PLAYER_STATE_PAUSE'].includes(state))return false;
    if(!engineHasFile(h.file,h.opened))return false;
    const k='currentItemPath';
    try{
        if(paths===undefined)paths=unwrap(await h.mp.getValue(k,600),k);
        return exactPath(paths,h.file) && !conflictsPath(paths,[h]) && engineHasFile(h.file,h.opened);
    }
    catch(e){return false;}
}
async function identity(meta,h,state,paths){
    if(conflictsPath(paths,[h]))return null;
    if(provesFile(meta,h))return 'metadata';
    // An explicit foreign identity must win over a stale folder notification.
    if(!Array.isArray(meta) || meta.some(r=>r && (r.key===16 || r.key==='FILE_NAME' ||
        r.key===42 || r.key==='DESCRIPTION') && r.value && r.value.stringValue))return null;
    return await activePath(h,state,paths)?'path':null;
}
// The same private inode can be identified by FILE_NAME/DESCRIPTION before
// currentItemPath reports its file entry. Background proof must accept the
// same positive identity as opening, while still requiring a live decoder FD.
async function activeFile(h,state,paths,meta){
    if(!inCache(h.file,h.cacheDir) || !['PLAYER_STATE_PLAY','PLAYER_STATE_PAUSE'].includes(state) ||
            !engineHasFile(h.file,h.opened))return false;
    try{
        if(meta===undefined)meta=unwrap(await h.mp.getValue('currentItemMetadata',600),'currentItemMetadata');
        if(paths===undefined)paths=unwrap(await h.mp.getValue('currentItemPath',600),'currentItemPath');
        return !!await identity(meta,h,state,paths) && engineHasFile(h.file,h.opened);
    }catch(e){return false;}
}
async function held(h,current){
    const read=async k=>unwrap(await h.mp.getValue(k,600),k);
    const route=require('./metadata_config').route;
    try{
        if(!current() || !await route(h))return false;
        const values=await Promise.all([read('currentItemMetadata'),read('playerState')]);
        if(!current() || !await identity(values[0],h,values[1]))return false;
        return current() && await route(h) && current();
    }catch(e){return false;}
}
module.exports={controlMarker,deletedControlMarker,engineReleased,deletedPlaybackStamp,deletedPinStamp,conflictsPath,fileStamp,engineHasFile,held,validMarker,provesFile,identity,activePath,activeFile,exactPath,inCache};
