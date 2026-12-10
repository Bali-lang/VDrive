'use strict';
// Node 8 can retain temporary frame/artwork allocations until well beyond the
// GUI's native memory budget. Collect on a timer, outside input/native callbacks.
function watch(log, options){
    options=options||{};
    const collect=options.collect===undefined?global.gc:options.collect;
    const usage=options.usage||(()=>process.memoryUsage());
    const interval=options.interval||4000,threshold=options.threshold||104*1048576;
    let timer=null,closed=false,lastLog=0;
    function schedule(){if(closed || typeof collect!=='function')return;timer=setTimeout(tick,interval);if(timer.unref)timer.unref();}
    function tick(){
        timer=null;if(closed)return;
        try{
            const before=usage();
            if(before.rss>=threshold){
                collect();const after=usage(),now=Date.now();
                if(log && log.info && now-lastLog>=30000){lastLog=now;log.info('GUI memory: rss '+Math.round(before.rss/1048576)+' -> '+Math.round(after.rss/1048576)+' MB, heap '+Math.round(before.heapUsed/1048576)+' -> '+Math.round(after.heapUsed/1048576)+' MB');}
            }
        }catch(error){/* Collection is optional; rendering and playback continue. */}
        schedule();
    }
    schedule();
    return {close:()=>{closed=true;clearTimeout(timer);timer=null;}};
}
module.exports={watch:watch};
