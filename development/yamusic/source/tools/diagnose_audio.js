#!/usr/bin/env node
'use strict';
// Read-only AudioManager inspection for an AUDIO_BUSY playback failure.
// Uses the installed service's descriptor and native queue; never connects,
// disconnects, stops a player, or changes audio settings.
const fs=require('fs'),path=require('path'),cp=require('child_process');
const ROOT='/var/opt/maga-yamusic-d/current';
function clean(text){return String(text||'').replace(/https?:\/\/\S+/g,'[url]').slice(0,1000);}
function rows(value){
    if(Array.isArray(value))return value;
    if(value && typeof value==='object'){
        const key=Object.keys(value).find(k=>Array.isArray(value[k]));if(key)return value[key];
    }
    return [];
}
function pick(value,names){
    const out={};names.forEach(name=>{if(value && Object.prototype.hasOwnProperty.call(value,name))out[name]=value[name];});return out;
}
function processInfo(pid){
    if(!Number.isInteger(pid) || pid<1)return {present:false};
    try{
        const stat=fs.readFileSync('/proc/'+pid+'/stat','utf8');
        return {present:true,pid:pid,name:fs.readFileSync('/proc/'+pid+'/comm','utf8').trim(),
            identity:fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim()+':'+stat.slice(stat.lastIndexOf(')')+2).split(' ')[19]};
    }catch(e){return {present:false,pid:pid};}
}
function status(unit){
    try{return cp.execFileSync('systemctl',['show',unit,'-p','ActiveState','-p','SubState','-p','MainPID'],
        {encoding:'utf8',timeout:2000,stdio:['ignore','pipe','pipe']}).trim();}
    catch(e){return 'unavailable: '+String(e.code||e.status||'ERROR');}
}
async function observe(root,log){
    log('date',new Date().toISOString());
    let version='unknown';try{
        const match=/^const VERSION=['"]([^'"]+)['"]/m.exec(fs.readFileSync(path.join(root,'daemon.js'),'utf8'));
        if(match)version=match[1];
    }catch(e){}
    log('version',version);
    ['maga-yamusic-d','jap-ridetube-d','maga-vkvideo-d','hmi'].forEach(name=>log('service.'+name,status(name+'.service')));
    const stateDir=path.resolve(root,'../state'),leaseFile=path.join(stateDir,'pcm-route.json');
    function leaseSnapshot(){
        try{
            const lease=pick(JSON.parse(fs.readFileSync(leaseFile,'utf8')),['connection','pid','identity','source','sink']);
            const owner=processInfo(lease.pid);
            return {lease:lease,owner:owner,ownerIdentityMatches:owner.present && owner.identity===lease.identity};
        }catch(e){return {error:String(e.code||'INVALID')};}
    }
    log('lease.before',leaseSnapshot());
    const Route=require(path.join(root,'am_route.js')).Route;
    const route=new Route({someip:'/usr/lib/someip.node',srcGen:'/usr/lib/oap-mainapp/src-gen',
        catalog:'/etc/oap/someip/someip-interfaces.json',appMgmt:'/usr/lib/oap-mainapp/src/AppManagement/AppManagement.js',
        oapgen:path.join(root,'oapgen.js'),stateDir:stateDir,log:message=>log('route.log',clean(message))});
    try{
        await route.init();
        log('sources',rows(await route.cc.callMethod('getListMainSources',{},2000)).slice(0,100)
            .map(row=>pick(row,['sourceID','name','sourceState','availability','sourceClassID'])));
        log('sinks',rows(await route.cc.callMethod('getListMainSinks',{},2000)).slice(0,100)
            .map(row=>pick(row,['sinkID','name','availability','sinkClassID'])));
        for(let i=0;i<3;i++){
            log('connections.'+i,rows(await route.connections()).slice(0,100)
                .map(row=>pick(row,['mainConnectionID','sourceID','sinkID','connectionState','delay'])));
            if(i<2)await new Promise(resolve=>setTimeout(resolve,500));
        }
        log('lease.after',leaseSnapshot());
    }finally{
        if(route.cc && route.cc.shutdown)await route.cc.shutdown().catch(()=>{});
    }
}
function main(){
    if(process.argv[2]!=='--observe'){
        const child=cp.spawnSync(process.execPath,[__filename,'--observe'],
            {encoding:'utf8',timeout:30000,maxBuffer:256*1024,killSignal:'SIGKILL'});
        if(child.stdout)process.stdout.write(child.stdout);
        if(child.error)console.error('audio diagnostic: '+String(child.error.code||'ERROR'));
        process.exitCode=child.status===0?0:1;return;
    }
    observe(ROOT,(event,data)=>console.log(JSON.stringify({event:event,data:data}))).then(()=>process.exit(0),error=>{
        console.error(JSON.stringify({event:'diagnostic.error',code:error.code||'ERROR',message:clean(error.message)}));process.exit(1);
    });
}
module.exports={observe:observe};
if(require.main===module)main();
