'use strict';
const assert=require('assert'),Audio=require('../../service/player_core').Audio;
const fs=require('fs'),os=require('os'),path=require('path'),cp=require('child_process');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'vk-inactive-')),file=path.join(root,'AAAAAAAAAAA','audio.m4a');
fs.mkdirSync(path.dirname(file));fs.writeFileSync(file,'test');
const engine=cp.spawn('python3',['-I','-u','-c',
    'import ctypes,sys; ctypes.CDLL(None).prctl(15,b"mediaengine",0,0,0); f=open(sys.argv[1],"rb"); print("ready",flush=True); sys.stdin.readline()',file]);
const ready=new Promise((resolve,reject)=>{engine.stdout.once('data',resolve);engine.once('error',reject);});
const native=[{key:16,value:{stringValue:file}}];
async function scenario(name,options){
    const rows=[{mainConnectionID:41,sourceID:1046,sinkID:1024,connectionState:options.state}];
    if(options.ambiguous)rows.push(Object.assign({},rows[0],{mainConnectionID:options.duplicate?41:42,connectionState:options.otherState || options.state}));
    const calls=[],held=new Map(), selected={current:()=>true,candidates:[]};
    let metaReads=0, listReads=0;
    const audio=new Audio({log:()=>{},cacheDir:root,routeNotifications:true,orphanCheck:selected,audioRetirements:held},{});
    if(options.retired)held.set(41,{id:41});
    audio.cc={
        isAvailable:async()=>true,
        getValue:async()=>{
            listReads++;
            if(options.becomesConnected && listReads===2)rows[0].connectionState=2;
            if(options.vanish && listReads===3)rows.splice(0);
            return rows.map(row=>Object.assign({},row));
        },
        callMethod:async(method)=>{
            calls.push(method);
            if(method==='disconnect'){
                if(options.keepInactive)rows[0].connectionState=4;
                else rows.splice(0);
                return {amError:'E_OK'};
            }
            if(method==='connect' && rows.length && options.collision && !(options.keepInactive && calls.includes('disconnect')))return {amError:'E_ALREADY_EXISTS',mainConnectionID:41};
            return {amError:'E_OK',mainConnectionID:41};
        }
    };
    audio.mp={
        getValue:async k=>{
            if(k==='playerState')return 'PLAYER_STATE_PLAY';
            if(k==='currentItemPath'){
                if(options.aba && !metaReads){
                    const observe=require('../../service/audio_lease').observe;
                    observe(audio.opts,[]);observe(audio.opts,rows);
                }
                return ++metaReads<=options.missingReads ? [] : [{name:file}];
            }
            if(k==='currentItemMetadata')return native;
            return ['FILE_NAME','DESCRIPTION'];
        },
        callMethod:async k=>{calls.push(k);return {EntError:'OK'};}
    };
    let failed=false;
    try{await audio.play(file);}catch(e){assert(e.unownedRoute);failed=true;}
    assert.strictEqual(failed,!!options.fail);
    assert.deepStrictEqual(calls,options.expected,name);
    if(options.retired)assert.strictEqual(held.has(41),false);
    if(options.fail)assert.strictEqual(audio.connId,null);
    console.log('PASS '+name+' ('+calls.join(', ')+')');
}
async function staleCleanup(){
    const retire=require('../../service/audio_retirement');
    const key='VK-Ride-'+Array(33).join('a');
    const oldNative=[{key:'DESCRIPTION',value:{stringValue:key}}];
    let resolveIdentity,readingIdentity;
    const reading=new Promise(resolve=>{readingIdentity=resolve;});
    let state=2;
    const calls=[];
    const row=()=>({mainConnectionID:41,sourceID:1046,sinkID:1024,connectionState:state});
    const audio=new Audio({log:()=>{}},{});
    const cc={isAvailable:async()=>true,getValue:async()=>[row()],callMethod:async name=>{
        calls.push(name);if(name==='connect')state=2;
        return {amError:'E_OK',mainConnectionID:41};
    }};
    const mp={getValue:async name=>{
        if(name==='currentItemMetadata'){
            readingIdentity();return new Promise(resolve=>{resolveIdentity=resolve;});
        }
        return ['FILE_NAME','DESCRIPTION'];
    },callMethod:async name=>{calls.push(name);return {EntError:'OK'};}};
    audio.cc=cc;audio.mp=mp;
    retire.remember(audio.opts,{id:41,file:file.replace('audio.m4a','audio.head.m4a'),marker:key,cc:cc,mp:mp});
    const pending=retire.reconcile(audio.opts,[row()],()=>true);
    await reading;
    state=4;
    await audio.play(file);
    resolveIdentity(oldNative);
    await pending;
    assert.deepStrictEqual(calls,['connect','playFile']);
    assert.strictEqual(audio.connId,41);
    assert.strictEqual(audio.activeFile,file);
    assert.strictEqual(audio.opts.audioRetirements.size,0);
    console.log('PASS delayed head-file cleanup cannot disconnect the new full file on reused ID and marker');
}
ready.then(()=>Promise.all([
    staleCleanup(),
    scenario('permanent inactive row, native grants own ID',{state:4,retired:true,expected:['connect','playFile']}),
    scenario('native refuses inactive row, ID never adopted',{state:'CS_DISCONNECTED',collision:true,fail:true,expected:['connect']}),
    scenario('inactive collision then row disappears',{state:4,collision:true,vanish:true,expected:['connect','connect','playFile']}),
    scenario('inactive collision, connected own file, verified release, inactive native grant',{
        state:4,collision:true,becomesConnected:true,keepInactive:true,
        expected:['connect','disconnect','connect','playFile']
    }),
    scenario('connecting then connected with late native identity',{state:1,becomesConnected:true,missingReads:1,expected:['disconnect','connect','playFile']}),
    scenario('suspended remains unowned',{state:5,fail:true,expected:[]}),
    scenario('observed reused ID stays blocked throughout the original play request',{state:2,aba:true,fail:true,expected:[]}),
    scenario('connected without current path remains unowned',{state:2,missingReads:Infinity,fail:true,expected:[]}),
    scenario('two disconnected IDs permit one fresh native grant',{state:4,ambiguous:true,expected:['connect','playFile']}),
    scenario('two disconnected IDs on native refusal are never adopted',{state:4,ambiguous:true,collision:true,fail:true,expected:['connect']}),
    scenario('duplicate disconnected ID is ambiguous',{state:4,ambiguous:true,duplicate:true,fail:true,expected:[]}),
    scenario('a second unknown state blocks a fresh native request',{state:4,ambiguous:true,otherState:'CS_UNKNOWN',fail:true,expected:[]})
])).catch(e=>{console.error(e);process.exitCode=1;}).then(()=>{
    engine.stdin.end();cp.execFileSync('rm',['-rf','--',root]);
});
