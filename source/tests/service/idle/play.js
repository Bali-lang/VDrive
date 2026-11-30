'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),m=require('./native-model'),openEngine=require('./native-engine');
const service=path.resolve(__dirname,'../../../service'),engine=openEngine(),results=[];
const fresh=kind=>{const s=m.model(service,engine,kind);
    s.session=s.opts.idleSession={visible:true,confirmed:false,foreground:()=>s.visible};return s;};
const start=s=>s.a.play(s.first,()=>s.current);
const names=s=>s.calls.map(c=>c.button||c.k);
function record(n,s,pass,extra){results.push(Object.assign({n,pass,calls:names(s)},extra||{}));}
let all=[];
(async()=>{
 await engine.ready;
 const negatives=['foreign-playing','paused','foreign-path','foreign-title','foreign-file-meta','clock-total','clock-elapsed','two-active','duplicate','failed-currentItemPath','failed-currentItemMetadata','failed-currentItemTime','failed-playerState','background','hide','disconnect','cancel','CC-ABA'];
 await Promise.all(negatives.map(async k=>{
    const s=fresh(k);all.push(s);
    if(k==='background')s.visible=false;
    let n=0;
    s.onRead=async key=>{if(key!=='playerState' || ++n!==1)return;
        if(k==='hide' || k==='disconnect')s.visible=false;
        if(k==='cancel')s.current=false;
        if(k==='CC-ABA'){const rows=s.rows.slice();s.publish([rows[0]]);s.publish(rows);}
    };
    let err=null;try{await start(s);}catch(e){err=e.message;}
    record(k,s,!s.calls.some(c=>c.k==='playFile'||c.k==='disconnect'||c.button),{err});
 }));
 for(const s of all)await s.dispose();all=[];
 const own=fresh('own');all.push(own);
 try{
    await start(own);record('foreground-positive',own,own.session.confirmed && own.a.connId===2 && own.a.grant.borrowed);
    await own.a.replay(own.full);
    const playing=fs.statSync(own.name),full=fs.statSync(own.full);
    record('head-full',own,own.a.activeFile===own.name && playing.dev===full.dev && playing.ino===full.ino);
    await own.a.seek(4500);record('seek-own',own,names(own).includes('setTime'));
    await own.a.release();if(own.opts.borrowClosing)await own.opts.borrowClosing;
    record('release-own',own,!names(own).includes('disconnect') && names(own).includes('STOP') && own.rows.some(r=>r.mainConnectionID===2) && !(own.opts.audioRetirements&&own.opts.audioRetirements.size));
    own.visible=false;await own.a.play(own.full,()=>true);
    record('confirmed-background-continuation',own,own.a.connId===2);
 }catch(e){record('positive-error',own,false,{err:e.message});}
 await own.dispose();all=[];
 const cancel=fresh('cancel-before-ack');all.push(cancel);
 cancel.onRequest=async()=>{cancel.current=false;await m.wait(50);return {EntError:'OK'};};
 let err;try{await start(cancel);}catch(e){err=e.message;}
 await cancel.a.release();record('cancel-ack-no-identity',cancel,!names(cancel).includes('STOP')&&!names(cancel).includes('disconnect')&&!cancel.session.confirmed,{err});
 const failed=fresh('playfile-reject');all.push(failed);
 try{await start(failed);}catch(e){err=e.message;}
 await failed.a.release();record('reject-no-identity',failed,!names(failed).includes('STOP')&&!names(failed).includes('disconnect')&&!failed.session.confirmed);
 console.log(JSON.stringify(results,null,2));
})().catch(e=>{console.error(e);process.exitCode=1;}).then(async()=>{
 for(const s of all)await s.dispose();
 await engine.close();
 if(results.some(r=>!r.pass))process.exitCode=1;
});
