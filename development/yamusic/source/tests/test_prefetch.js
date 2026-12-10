'use strict';
// Exercise the real daemon/player with a controllable provider and native peer.
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path');
const create=require('../service/daemon').create,U=require('../service/util');
const track=id=>({type:'track',id:String(id),title:'Track '+id,artist:'Fixture',durationMs:240000,available:true});
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function deferred(){let resolve,reject;const promise=new Promise((r,j)=>{resolve=r;reject=j;});return {promise,resolve,reject};}
async function until(test){for(let n=0;n<1000;n++){if(test())return;await new Promise(resolve=>setTimeout(resolve,2));}throw new Error('Fixture timed out');}
function fixture(){
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'yamusic-prefetch-'));
    U.mkdir(path.join(root,'state'),0o700);
    U.write(path.join(root,'state/account.json'),{uid:'101',access_token:'fixture-a',plus:true,refresh_token:'fixture-refresh',expires_at:Date.now()+3600000});
    const f={root,calls:[],played:[],holds:new Map(),jobs:new Map(),networkOff:false,delayCancel:false,refresh:null,refreshStarted:false};
    let clock=0,running=false;
    const audio={pathKnown:true,ownedFiles:new Set(),init:async()=>{},dropLeftovers:async()=>{},
        ownsConnection:async()=>running,currentPath:async()=>audio.path,
        currentState:async()=>running?'PLAYER_STATE_PLAY':'PLAYER_STATE_STOP',currentTime:async()=>({elapsed:clock+=25,total:240000}),
        play:async(file,current)=>{assert(current());assert(fs.existsSync(file));audio.path=file;clock=0;running=true;audio.ownedFiles=new Set([file]);f.played.push(fs.readFileSync(file,'utf8'));},
        replay:async(file,current)=>{const before={path:audio.path,clock:{elapsed:clock,total:240000},state:await audio.currentState()};await audio.play(file,current);return before;},
        release:async()=>{running=false;audio.ownedFiles.clear();}};
    f.app=create({root,noSetuid:true,audio,emit:()=>{},log:()=>{},handoff:async()=>{},audioOptions:{audioStartWaitMs:80,audioSeekPollMs:3},
        cancel:owner=>{const job=f.jobs.get(owner);if(job){job.cancelled=true;if(!f.delayCancel)job.gate.reject(U.error('cancelled','CANCELLED'));}},
        backend:async(method,args,owner)=>{
            f.calls.push({method,args,owner});
            if(method==='auth_refresh'){f.refreshStarted=true;return f.refresh.promise;}
            if(method==='auth_start')return {device_code:'fixture-device',url:'https://example.invalid',code:'ABCD',expires_in:300,interval:1};
            if(method==='auth_poll')return {state:'signed_in',credentials:{access_token:'fixture-b',uid:'202',expires_at:Date.now()+3600000}};
            if(method==='profile')return {connected:true,uid:'202',name:'B',plus:true};
            if(method==='feedback')return true;
            if(method==='browse' || method==='wave')return f.extend(method,args);
            assert.strictEqual(method,'download');assert(!f.networkOff,'ready tracks must play with the provider offline');
            const gate=f.holds.get(args.id+'-'+args.quality),partial=args.path+'.part';
            if(gate){
                const job={gate,cancelled:false};f.jobs.set(owner,job);fs.writeFileSync(partial,'partial');
                try{await gate.promise;if(job.cancelled)throw U.error('cancelled','CANCELLED');}
                finally{f.jobs.delete(owner);}
            }
            fs.writeFileSync(args.path,'track '+args.id+' '+args.quality+' account '+args.credentials.uid);
            if(fs.existsSync(partial))fs.unlinkSync(partial);
            return {durationMs:240000,source:{codec:'mp3',quality:args.quality}};
        }});
    f.downloads=id=>f.calls.filter(c=>c.method==='download' && c.args.id===String(id));
    f.eof=async()=>{f.app.player.nativeClock={elapsed:239000,at:Date.now()};f.app.player.onTime({elapsed:239500,total:240000});running=false;await f.app.player.onState('PLAYER_STATE_STOP');};
    f.close=async()=>{f.holds.forEach(gate=>gate.resolve());if(f.refresh)f.refresh.resolve({access_token:'refreshed',expires_at:Date.now()+3600000});await f.app.close();U.remove(root);};
    return f;
}
async function withFixture(run){const f=fixture();try{await run(f);}finally{await f.close();}}
const watchdog=setTimeout(()=>{console.error('Unsettled player/prefetch fixture');process.exit(1);},20000);
(async()=>{
    for(const end of [false,true]){
        await withFixture(async f=>{
            await f.app.player.play([track(1),track(2)],0);await f.app.player.prefetch(f.app.player.gen);
            assert.strictEqual(f.downloads(2).length,1);const before=f.calls.length;f.networkOff=true;
            if(end){await f.eof();await until(()=>f.app.player.item().id==='2' && f.app.player.state==='playing');}
            else await f.app.handle({cmd:'next'});
            assert.strictEqual(f.app.player.item().id,'2');assert.strictEqual(f.app.player.state,'playing');
            assert.strictEqual(f.calls.length,before,'a prepared transition needs no provider call');
        });
        await withFixture(async f=>{
            const gate=deferred();f.holds.set('2-nq',gate);
            await f.app.player.play([track(1),track(2)],0);const warming=f.app.player.prefetch(f.app.player.gen);
            await until(()=>f.downloads(2).length===1);const owner=f.downloads(2)[0].owner;
            let next;if(end)await f.eof();else next=f.app.handle({cmd:'next'});
            await tick();assert.strictEqual(f.downloads(2).length,1);assert(!f.jobs.get(owner).cancelled,'the adopted download must survive the transition');
            gate.resolve();await warming;if(next)await next;
            await until(()=>f.app.player.item().id==='2' && f.app.player.state==='playing');
            assert.strictEqual(f.downloads(2).length,1,'only the remaining bytes are awaited, without a fresh download');
        });
    }
    await withFixture(async f=>{
        await f.app.player.play([track(1),track(2),track(3)],0);
        const random=Math.random;let draws=0;Math.random=()=>++draws===1?0:0.99;
        try{
            await f.app.handle({cmd:'shuffle',on:true});await f.app.player.prefetch(f.app.player.gen);
            assert.strictEqual(f.downloads(2).length,1);f.networkOff=true;
            await f.app.handle({cmd:'next'});assert.strictEqual(f.app.player.item().id,'2');assert.strictEqual(draws,1);
        }finally{Math.random=random;}
    });
    await withFixture(async f=>{
        await f.app.player.play([track(1),track(2)],0);await f.app.handle({cmd:'repeat',mode:'one'});
        await f.app.player.prefetch(f.app.player.gen);assert.strictEqual(f.downloads(2).length,1);f.networkOff=true;
        const before=f.played.length;await f.eof();await until(()=>f.played.length===before+1 && f.app.player.state==='playing');
        assert.strictEqual(f.app.player.item().id,'1');await f.app.handle({cmd:'next'});assert.strictEqual(f.app.player.item().id,'2');
    });
    await withFixture(async f=>{
        const gate=deferred();f.holds.set('2-nq',gate);f.delayCancel=true;
        await f.app.player.play([track(1),track(2)],0);const warming=f.app.player.prefetch(f.app.player.gen);
        await until(()=>f.downloads(2).length===1);const dir=path.dirname(f.downloads(2)[0].args.path);
        const pause=f.app.handle({cmd:'pause'});await tick();assert(fs.existsSync(path.join(dir,'audio.mp3.part')),'a writer directory survives until the worker closes');
        gate.reject(U.error('worker closed','CANCELLED'));await pause;await warming;
        assert.strictEqual(f.app.player.state,'paused');assert(!fs.existsSync(dir));assert.strictEqual(f.played.length,1);
    });
    await withFixture(async f=>{
        const gate=deferred();f.holds.set('2-nq',gate);
        await f.app.player.play([track(1),track(2),track(3)],0);const warming=f.app.player.prefetch(f.app.player.gen);
        await until(()=>f.downloads(2).length===1);
        const first=f.app.handle({cmd:'next'});await tick();const second=f.app.handle({cmd:'next'});
        await Promise.all([warming,first,second]);assert.strictEqual(f.app.player.item().id,'3');
        assert.strictEqual(f.played.length,2);assert(f.played[1].indexOf('track 3 ')===0,'a superseded transition cannot play its late result');
    });
    await withFixture(async f=>{
        const gate=deferred();f.holds.set('2-nq',gate);
        await f.app.player.play([track(1),track(2)],0);const warming=f.app.player.prefetch(f.app.player.gen);
        await until(()=>f.downloads(2).length===1);
        await f.app.handle({cmd:'quality',quality:'lossless'});await warming;await f.app.player.prefetch(f.app.player.gen);
        assert.strictEqual(f.app.player.source.quality,'nq');assert.strictEqual(f.downloads(2).length,2);
        assert.strictEqual(f.downloads(2)[1].args.quality,'lossless');await f.app.handle({cmd:'next'});assert.strictEqual(f.app.player.source.quality,'lossless');
    });
    await withFixture(async f=>{
        const gate=deferred();f.holds.set('2-nq',gate);
        await f.app.player.play([track(1),track(2)],0);const warming=f.app.player.prefetch(f.app.player.gen);
        await until(()=>f.downloads(2).length===1);
        await f.app.handle({cmd:'queue_add',where:'next',items:[track(3)]});await warming;
        await until(()=>f.app.player.files.has('3-nq'));
        assert(!f.jobs.get(f.downloads(2)[0].owner).cancelled,'the displaced first choice is still inside the window');
        f.networkOff=true;await f.app.handle({cmd:'next'});assert.strictEqual(f.app.player.item().id,'3');
        gate.resolve();await f.app.player.prefetch(f.app.player.gen);
    });
    await withFixture(async f=>{
        await f.app.player.play([track(1)],0);f.refresh=deferred();f.app.account.saved.expires_at=Date.now();
        f.app.player.add([track(2)],'end');
        const warming=f.app.player.prefetch(f.app.player.gen);await until(()=>f.refreshStarted);
        const pause=f.app.handle({cmd:'pause'});await tick();
        f.refresh.resolve({access_token:'refreshed',expires_at:Date.now()+3600000});await Promise.all([pause,warming]);
        assert.strictEqual(f.downloads(2).length,0,'cancellation while refreshing credentials cannot launch a late worker');
        assert.strictEqual(f.app.player.state,'paused');
    });
    await withFixture(async f=>{
        await f.app.player.play([track(1)],0);assert(f.played[0].includes('account 101'));
        await f.app.handle({cmd:'auth_start'});f.app.account.pending.next=0;await f.app.handle({cmd:'auth_poll'});await f.app.player.chain;
        assert.strictEqual(f.app.player.state,'idle');await f.app.player.play([track(1)],0);
        assert.strictEqual(f.downloads(1).length,2);assert(f.played[1].includes('account 202'),'the next account cannot inherit the preceding account cache');
    });
    for(const wave of [false,true]){
        await withFixture(async f=>{
            const p=f.app.player,gate=deferred(),method=wave?'wave':'browse';
            f.extend=()=>gate.promise;
            await p.play([track(1),track(2)],0,wave?{session:'s',batch:'a'}:null,wave?null:{section:'playlist',page:0,more:true});
            await until(()=>f.calls.some(c=>c.method===method));assert.strictEqual(p.item().id,'1');
            const extension=f.calls.find(c=>c.method===method);
            if(wave)assert.deepStrictEqual(extension.args.queue,['1','2']);else assert.strictEqual(extension.args.page,1);
            await p.next(true);const next=p.next(true);await tick();
            assert.strictEqual(f.calls.filter(c=>c.method===method).length,1,'early boundary joins the outstanding page/batch');
            gate.resolve({items:[3,4,5,6,7].map(track),page:1,more:false,session:'s',batch:'b'});
            await next;await p.prefetch(p.gen);assert.strictEqual(p.item().id,'3');assert.strictEqual(f.downloads(3).length,1);
            if(wave){
                const events=f.calls.filter(c=>c.method==='feedback').map(c=>c.args);
                assert.deepStrictEqual(events.filter(e=>e.event==='trackStarted').map(e=>e.batch),['a','a','b']);
                assert(!events.some(e=>e.id==='4' || e.id==='5'),'prefetch cannot send listening feedback');
            }
        });
    }
    await withFixture(async f=>{
        const p=f.app.player,items=Array.from({length:1000},(_,n)=>track(n+1));
        f.extend=async()=>({items:[track(1001),track(1002),track(1003)],page:1,more:false});
        await p.play(items,998,null,{section:'playlist',page:0,more:true});await p.prefetch(p.gen);
        assert.strictEqual(p.items.length,1000);assert.strictEqual(p.item().id,'999');
        for(const id of [998,999,1000,1001,1002])assert(p.files.has(id+'-nq'));
        assert.strictEqual(p.files.size,5);f.networkOff=true;
        await p.next(true);await p.next(true);assert.strictEqual(p.item().id,'1001');assert.strictEqual(f.downloads(1001).length,1);
    });
    console.log('PASS: ready/offline and in-flight skip/EOF, stable shuffle, repeat-one manual next, cancelled writer lifetime, rapid skips, queue/quality replan, refresh cancellation and account isolation');
})().catch(error=>{console.error(error.stack);process.exitCode=1;}).then(()=>clearTimeout(watchdog));
