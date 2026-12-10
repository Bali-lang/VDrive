'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
const T=require('./trace');
function watch(ctx,snapshot,options){
    options=options||{};
    const out=text=>{try{if(ctx.log&&ctx.log.info)ctx.log.info('YAD_DIAG '+text);}catch(ignore){}};
    const trace=new T.Trace({component:'gui',version:ctx.spec&&ctx.spec.version,write:out,terminal:out});
    const state=()=>{try{return Object.assign(T.memory(),snapshot());}catch(ignore){return {};}};
    const app=ctx.app,proc=options.processObject===undefined?(app&&typeof app.on==='function'?process:null):options.processObject;
    const shutdown=()=>trace.terminal('shutdown',Object.assign(state(),{reason:'mainapp'}));
    const fatal=error=>trace.terminal('fatal',state(),error);
    const unhandled=error=>trace.terminal('unhandled',state(),error);
    const exit=code=>trace.terminal('exit',Object.assign(state(),{exitCode:code,reason:'process'}));
    if(app&&typeof app.on==='function')app.on('shutdown',shutdown);
    let fatalArmed=false,unhandledArmed=false,closed=false;
    function arm(){
        if(closed||!proc||typeof proc.prependListener!=='function')return;
        // Observe an existing SDK policy; never replace the default fatal policy.
        if(!fatalArmed&&proc.listenerCount('uncaughtException')){proc.prependListener('uncaughtException',fatal);fatalArmed=true;}
        if(!unhandledArmed&&proc.listenerCount('unhandledRejection')){proc.prependListener('unhandledRejection',unhandled);unhandledArmed=true;}
    }
    arm();if(proc)proc.on('exit',exit);
    const bootstrap=setTimeout(arm,1000);if(bootstrap.unref)bootstrap.unref();
    trace.record('start',state());
    const timer=setInterval(()=>trace.record('heartbeat',state()),30000);if(timer.unref)timer.unref();
    return {record:(event,value,error)=>trace.record(event,Object.assign(state(),value),error),
        close:()=>{
            if(closed)return Promise.resolve();closed=true;
            clearInterval(timer);clearTimeout(bootstrap);
            if(app&&typeof app.removeListener==='function')app.removeListener('shutdown',shutdown);
            if(proc&&typeof proc.removeListener==='function'){
                proc.removeListener('uncaughtException',fatal);proc.removeListener('unhandledRejection',unhandled);proc.removeListener('exit',exit);
            }
            trace.terminal('shutdown',Object.assign(state(),{reason:'close'}));return trace.close();
        }};
}
module.exports={watch};
