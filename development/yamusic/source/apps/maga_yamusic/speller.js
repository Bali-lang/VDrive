'use strict';
/**
 * The HMI's own full-screen free-text speller, opened as the Store app opens it: the use case
 * 02076b22-d19b-4aef-9e8c-0d7305d8b88c through the SDK's use case factory (needs the
 * usecasemanagement proxies, which build.py gives every app).
 *
 *   spell(ctx.app, 'Search videos').then((text) => ...)   // text, or null when left without OK
 *
 * Interaction parameters: 4 the title (22 characters show), 102 the text so far (each keystroke),
 * 105 present once the driver pressed OK. Written for this kit (the Store's speller.js is GPL).
 */
const USE_CASE = '02076b22-d19b-4aef-9e8c-0d7305d8b88c';
const P_TITLE = 4, P_INPUT = 102, P_OK = 105;
const FINAL = ['ABORTED', 'FAILED', 'COMPLETED'];

function spell(app, title) {
    return new Promise((resolve, reject) => {
        let inst, subscription, text='', done=false;
        const timer=setTimeout(()=>finish(new Error('Яндекс Музыка не дождалась клавиатуры BMW')),10000);
        function unsubscribe(){
            if(!inst || subscription===undefined || subscription===null)return;
            const id=subscription;subscription=null;
            Promise.resolve().then(()=>inst.proxy.notify.unsubscribe(id)).catch(()=>{});
        }
        function finish(error,value){
            if(done)return;
            done=true;clearTimeout(timer);unsubscribe();
            if(error)reject(error);else resolve(value);
        }
        async function start(){
            const factory=await app.getUseCaseFactory();if(done)return;
            inst=await factory.create(USE_CASE);if(done)return;
            await inst.proxy.init();if(done)return;
            await inst.proxy.waitUntilAvailable();if(done)return;
            subscription=await inst.proxy.notify.subscribe(n=>{
                if(done)return;
                const p=n && n.interactionParameters;
                const has=k=>!!p && typeof p.has==='function' && p.has(k);
                if(has(P_INPUT))text=String(p.get(P_INPUT));
                if(has(P_OK))finish(null,text);
                else if(n && FINAL.indexOf(n.interactionState)>=0)finish(null,null);
            });
            if(done){unsubscribe();return;}
            const state=await inst.proxy.interactionState.getValue();
            if(done)return;
            if(state!=='READY')throw new Error('speller is '+state+', not READY');
            await inst.proxy.start({token:inst.token,startParameters:new Map([[P_TITLE,String(title).slice(0,22)]])});
            // Only startup is bounded. The user can keep the open keyboard as long as needed.
            clearTimeout(timer);
        }
        start().catch(error=>finish(error));
    });
}

module.exports = { spell };
