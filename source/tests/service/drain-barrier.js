'use strict';
const path=require('path'),fs=require('fs');
const source=path.resolve(process.argv[2] || path.join(__dirname,'../..')),service=path.join(source,'service');
const native=path.join(source,'tests/service/idle');
const engine=require(path.join(native,'native-engine'))();
const {model,row,wait}=require(path.join(native,'native-model'));
const mode=process.env.DRAIN_CASE || 'reopen';
function session(){return {foreground:()=>true,primary:()=>true,sameFocus:()=>true,askFocus:async()=>'unavailable'};}
async function run(){
    await engine.ready;
    const s=model(service,engine,'own'), a=s.a, base=Date.now(), log=[];
    const note=(event,id)=>log.push({at:Date.now()-base,event,id});
    let next=2,expire=null,expired=false,lastFile=null,opened=false,interrupted=false;
    s.publish([]);
    a.cc.callMethod=async (name,arg)=>{
        if(name==='connect'){
            if(s.rows.length){note('connect-existing',s.rows[0].mainConnectionID);return {amError:'E_ALREADY_EXISTS',mainConnectionID:s.rows[0].mainConnectionID};}
            const id=next++;s.publish([row(id,2)]);note('connect-new',id);return {amError:'E_OK',mainConnectionID:id};
        }
        if(name==='disconnect'){
            const old=arg.mainConnectionID;
            note('disconnect-ACK',old);
            if(!expire)expire=setTimeout(()=>{
                expired=true;
                if(s.rows.some(r=>r.mainConnectionID===old)){
                    if(opened)interrupted=true;
                    note('old-id-removed',old);s.publish(s.rows.filter(r=>r.mainConnectionID!==old));
                    s.state='PLAYER_STATE_STOP';s.path=[];s.time={elapsed:0,total:0};s.meta=[];
                    engine.open(null);
                }
            },mode==='deadline'?30000:4000);
            return {amError:'E_OK'};
        }
        throw Error(name);
    };
    const method=a.mp.callMethod.bind(a.mp);
    a.mp.callMethod=async (name,arg)=>{
        if(name==='sendButtonEvent' && arg.button==='STOP'){note('STOP',s.rows[0] && s.rows[0].mainConnectionID);s.state='PLAYER_STATE_PAUSE';return {EntError:'OK'};}
        if(name==='playFile'){
            if(!s.rows.length)throw Error('playFile with no route');
            if(lastFile)opened=true;
            note(opened?'play-second':'play-first',s.rows[0].mainConnectionID);lastFile=arg.path;
        }
        return method(name,arg);
    };
    try{
        s.opts.idleSession=session(); await a.play(s.full);
        if(!a.grant || a.grant.borrowed)return Promise.reject(Error('first was not owned'));
        const first=a.activeFile;
        await a.release();note('release-return',null);
        if(!expire)throw Error('old disconnect not issued');
        fs.unlinkSync(s.full);
        await wait(500);
        const focus=s.opts.idleSession=session();let err, keep=true;
        if(mode==='cancel')setTimeout(()=>{keep=false;note('cancel',null);},300);
        if(mode==='foreign-focus')setTimeout(()=>{focus.sameFocus=()=>false;note('focus-changed',null);},300);
        if(mode==='foreign-file')setTimeout(async()=>{
            focus.sameFocus=()=>false;
            const f=path.join(s.opts.cacheDir,'another-app.m4a');fs.writeFileSync(f,'other app');
            s.publish([{mainConnectionID:8,sourceID:2025,sinkID:1024,connectionState:2}]);
            await s.playing(f);note('other-player-active',8);
        },300);
        const started=Date.now();
        try{await a.play(s.first,()=>keep);}catch(e){err=e.message;}
        const waitForResult=Date.now()-started;
        note('second-return',a.connId);
        if(mode!=='deadline')for(let i=0;!expired && i<120;i++)await wait(50);
        await wait(120);
        let ok=!!(!err && opened && expired && !interrupted && s.rows.some(r=>r.mainConnectionID===a.connId) && !a.grant.revoked && s.state==='PLAYER_STATE_PLAY');
        if(mode==='cancel' || mode==='foreign-focus' || mode==='foreign-file')ok=!opened && waitForResult<1200 && !log.some(e=>e.event==='connect-existing');
        if(mode==='foreign-file')ok=ok && s.rows.length===1 && s.rows[0].mainConnectionID===8 && s.state==='PLAYER_STATE_PLAY' && log.every(e=>e.id!==8||e.event==='other-player-active');
        if(mode==='deadline')ok=!opened && waitForResult>=11500 && waitForResult<14000 && err==='Аудиомаршрут BMW ещё занят';
        console.log(JSON.stringify({mode,firstWasPinned:first!==s.full,opened,expired,interrupted,secondError:err||null,waitForResult,ok,events:log},null,2));
        if(!ok)process.exitCode=1;
    }finally{clearTimeout(expire);await s.dispose();}
}
run().catch(e=>{console.error(e);process.exitCode=2;}).then(()=>engine.close());
