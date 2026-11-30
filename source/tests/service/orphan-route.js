'use strict';
const assert=require('assert'),path=require('path'),fs=require('fs'),os=require('os'),cp=require('child_process');
const retire=require('../../service/audio_retirement'),ident=require('../../service/audio_identity'),lease=require('../../service/audio_lease');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'vk-restart-review-'));
const engine=cp.spawn('python3',['-I','-u','-c',[
    'import ctypes,sys','ctypes.CDLL(None).prctl(15,b"mediaengine",0,0,0)','f=None','for line in sys.stdin:',
    ' if f: f.close()',' f=open(line.strip(),"rb") if line.strip() else None',' print("ok",flush=True)'
].join('\n')]);
const row={mainConnectionID:77,sourceID:1046,sinkID:1024,connectionState:2};
async function scenario(rel,mode){
    const file=path.join(root,rel);
    const parts=rel.split('/');let dir=root;
    for(const part of parts.slice(0,-1)){dir=path.join(dir,part);if(!fs.existsSync(dir))fs.mkdirSync(dir);}
    fs.writeFileSync(file,'immutable');
    await new Promise(res=>{engine.stdout.once('data',res);engine.stdin.write((mode==='closed'?'':file)+'\n');});
    const methodCalls=[];
    const a={opts:{cacheDir:root,routeNotifications:true,retireNativeAudio:true,routeNotifications:true,log:()=>{}},
        cc:{getValue:async()=>[row],callMethod:async(method)=>{methodCalls.push(method);return {amError:'E_OK'};}},
        mp:{getValue:async k=>{
            if(k==='playerState')return mode==='stopped'?'PLAYER_STATE_STOP':'PLAYER_STATE_PLAY';
            if(k==='currentItemPath')return [{name:mode==='conflict'?'/other/file.m4a':file}];
            if(k==='currentItemMetadata'){
                if(mode==='aba'){lease.observe(a.opts,[]);lease.observe(a.opts,[row]);}
                if(mode==='with-description' || mode==='foreign-marker' || mode==='unknown-only'){
                    const marker=mode==='foreign-marker'?'foreign':'VK-Ride-'+Array(33).join('a');
                    const fields=[{key:'DESCRIPTION',value:{stringValue:marker}}];
                    if(mode!=='unknown-only')fields.push({key:'FILE_NAME',value:{stringValue:file}});
                    return fields;
                }
                return mode==='conflict'?[{key:'FILE_NAME',value:{stringValue:file}}]:[];
            }
            return [];
        }}};
    lease.observe(a.opts,[row]);
    const valid=()=>true,claim={current:valid,candidates:[]};
    const fd=ident.engineHasFile(file,ident.fileStamp(file));
    assert.strictEqual(fd,mode!=='closed');
    await retire.recover(a,[row],claim,valid);
    return {relative:rel,inCache:ident.inCache(file,root),nativeFD:fd,methodCalls:methodCalls};
}
(async()=>{
    for(const rel of ['.native-vk/'+Array(33).join('a')+'.m4a','vod-seek-UVWXYZ/audio.m4a','live-UVWXYZ/w0/audio.m4a','live-UVWXYZ/index.m3u8']){
        const r=await scenario(rel);
        assert.deepStrictEqual(r.methodCalls,['disconnect']);
        const withDescription=await scenario(rel,'with-description');
        assert.deepStrictEqual(withDescription.methodCalls,['disconnect']);
    }
    for(const mode of ['stopped','conflict','aba','closed','foreign-marker','unknown-only']){
        const r=await scenario('vod-seek-UVWXYZ/audio.m4a',mode);
        assert.deepStrictEqual(r.methodCalls,[],mode);
    }
    console.log('PASS recover own pin, seek and live files with native FD; STOP, foreign path, revoked row and closed descriptor rejected');
})().catch(e=>{console.error(e);process.exitCode=1;}).then(()=>{engine.stdin.end();cp.execFileSync('rm',['-rf','--',root]);});
