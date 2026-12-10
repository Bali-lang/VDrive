'use strict';
// Run with Node 8 or 22. --measure is also usable with PLAYER_SERVICE_DIR pointing at 0.3.0.
const assert=require('assert'),http=require('http'),cp=require('child_process');
const fs=require('fs'),os=require('os'),path=require('path');
const HTTP_MS=90,WORKER_MS=45,ADDON_MS=10;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function gate(){let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};}
function now(){const t=process.hrtime();return Math.round(t[0]*1000+t[1]/1e6);}
async function until(check,message){
    const end=now()+5000;
    while(!check()){if(now()>=end)throw new Error(message);await sleep(4);}
}
function bounded(promise,message){
    let timer;
    const timeout=new Promise((r,reject)=>{timer=setTimeout(()=>reject(new Error(message)),5000);});
    return Promise.race([promise,timeout]).then(value=>{clearTimeout(timer);return value;},e=>{clearTimeout(timer);throw e;});
}

// Each transfer is a separate process. The parent may hold its exit after cancel, like a
// worker still holding its .part file. A download settles only on child close.
function worker(){
    let request,sink,aborted=false;
    process.on('message',msg=>{
        if(msg.op==='close')return process.exit(0);
        if(msg.op==='cancel'){
            aborted=true;
            if(request)request.destroy();
            if(sink)sink.destroy();
            return;
        }
        const fail=e=>{if(!aborted){console.error(e.message);process.exit(1);}};
        sink=fs.createWriteStream(msg.file+'.part');
        sink.on('error',fail);
        request=http.get(msg.url,response=>{
            response.on('error',fail);
            response.pipe(sink);
            sink.on('finish',()=>setTimeout(()=>{
                if(aborted)return;
                fs.renameSync(msg.file+'.part',msg.file);
                process.disconnect();
            },WORKER_MS));
        });
        request.on('error',fail);
    });
}
const track=id=>({type:'track',id:String(id),title:'Track '+id,available:true});
async function fixture(opts){
    const service=process.env.PLAYER_SERVICE_DIR || path.resolve(__dirname,'../service');
    const Player=require(path.join(service,'player')).Player,U=require(path.join(service,'util'));
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'yamusic-latency-'));
    const f={http:[],workers:[],ops:[],log:[],art:[],frames:[],holds:new Map(),buttons:gate(),artGate:gate()};
    const server=http.createServer(async(req,res)=>{
        const id=req.url.slice(1);
        f.http.push(id);res.write(id);
        await sleep(HTTP_MS);
        if(f.holds.has(id))await f.holds.get(id).promise;
        res.end('\n');
    });
    await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
    const base='http://127.0.0.1:'+server.address().port+'/';
    const duration=id=>opts.path?180000:180000+Number(id)*3000;
    const listeners={},routes=[];let file=null,nativeId='',started=0,forwarding=['STOP'];
    let inAddon=false;
    const round=async(name,fn)=>{
        assert(!inAddon,'the two native proxies must share one serial queue');inAddon=true;
        f.ops.push({name,at:now()});
        try{await sleep(ADDON_MS);return await fn();}finally{inAddon=false;}
    };
    const binding={buildProxy:async()=>({
        init:async()=>{},isAvailable:async()=>true,subscribe:async spec=>{listeners[spec.name]=spec.onReceive;},
        getValue:name=>round(name,async()=>{
            if(name==='listOfMainConnections')return routes.slice();
            if(name==='currentItemTime')return {elapsed:now()-started,total:duration(nativeId)};
            if(name==='currentItemPath')return {path:file};
            if(name==='playerState')return file?'PLAYER_STATE_PLAY':'PLAYER_STATE_STOP';
            assert.strictEqual(name,'configureButtonEventForwarding');
            if(opts.buttons)await f.buttons.promise;
            return forwarding.slice();
        }),
        setValue:(name,value)=>round(name,()=>{forwarding=value.slice();}),
        callMethod:(name,args)=>round(name,()=>{
            if(name==='connect'){
                assert.deepStrictEqual(args,{sourceID:1046,sinkID:1024});
                routes.push(Object.assign({mainConnectionID:7,connectionState:2},args));
                return {mainConnectionID:7,amError:'E_OK'};
            }
            if(name==='disconnect'){routes.length=0;return {amError:'E_OK'};}
            if(name==='playFile'){
                file=args.path;nativeId=fs.readFileSync(file,'utf8').trim();started=now();
                // Deliberately stale notifications even on an acknowledged replacement.
                listeners.playerState('PLAYER_STATE_PLAY');listeners.currentItemTime({elapsed:56,total:180000});
            }else assert.strictEqual(name,'sendButtonEvent');
            return {EntError:'OK'};
        })
    })};
    function download(method,args,owner){
        assert.strictEqual(method,'download');
        const child=cp.fork(__filename,['--worker'],{stdio:['ignore','ignore','inherit','ipc']});
        const job={child,id:args.id,file:args.path,owner,cancelled:false,closed:false};
        f.workers.push(job);
        const done=new Promise((resolve,reject)=>{
            child.once('error',reject);
            child.once('close',code=>{
                job.closed=true;
                if(job.cancelled)return reject(U.error('worker closed','CANCELLED'));
                if(code!==0)return reject(new Error('worker exit '+code));
                resolve({durationMs:duration(args.id)});
            });
        });
        child.send({op:'get',file:args.path,url:base+args.id});
        return done;
    }
    f.player=new Player({cacheDir:root,uid:()=>process.getuid(),quality:()=>'nq',log:s=>f.log.push(s),
        emit:e=>{if(e.ev==='player' && e.state==='playing')f.frames.push({id:e.item.id,at:now()});},
        handoff:async()=>{},call:download,cancel:owner=>{
            const job=f.workers.find(j=>j.owner===owner && !j.closed);
            if(job && !job.cancelled){job.cancelled=true;job.child.send({op:'cancel'});if(job.id!==opts.holdClose)job.child.send({op:'close'});}
        },
        prepareArtwork:item=>{f.art.push(item.id);if(item.id==='4')throw new Error('missing cover');return f.artGate.promise;},
        audioOptions:{someip:binding,srcGen:root,catalog:path.join(root,'missing'),etcDir:root,availWaitMs:500,
            audioStartWaitMs:700,log:s=>f.log.push(s)}});
    const desc=(await f.player.audio.descriptions()).MediaPlayer;
    if(opts.path)desc.fields.currentItemPath={getter:{id:14}};
    if(opts.buttons){
        const buttons={t:'Enum',e:{STOP:2,ITEM_NEXT:3,ITEM_PREV:4}};
        desc.fields.configureButtonEventForwarding={getter:{id:520},setter:{id:536},schema:{t:'ArrayD',e:buttons}};
        desc.events.buttonEventForward={schema:{t:'Struct',e:[Object.assign({n:'button'},buttons)]}};
    }
    f.close=async()=>{
        f.buttons.resolve();f.artGate.resolve();f.holds.forEach(g=>g.resolve());
        const stopping=f.player.stop();
        f.workers.forEach(j=>{if(!j.closed && j.child.connected)j.child.send({op:'close'});});
        await stopping;
        await new Promise(resolve=>server.close(resolve));U.remove(root);
    };
    return f;
}
async function runFixture(options,test){
    const f=await fixture(options);
    try{await bounded(test(f),'latency fixture stalled');}finally{await f.close();}
}
function observation(f,after,start,target,label){
    const played=f.frames[f.frames.length-1];assert.strictEqual(played.id,target);
    const ops=f.ops.slice(after),index=ops.findIndex(op=>op.name==='playFile');
    assert(index>=0);
    const pre=ops.slice(0,index),post=ops.slice(index+1).filter(op=>op.at<=played.at);
    const ms=ops[index].at-start,total=played.at-start;
    console.log(label+' command_to_playFile_ms='+ms+' command_to_verified_ms='+total+
        ' calls_before_playFile='+pre.length+' calls_after_playFile='+post.length+' target_http='+f.http.filter(id=>id===target).length);
    return {ms,total,pre:pre.map(op=>op.name),post:post.map(op=>op.name)};
}
async function measure(hasPath){
    await runFixture({path:hasPath},async f=>{
        const p=f.player;
        await p.play([track(1),track(2)],0);await p.prefetch(p.gen);
        const n=f.ops.length,start=now();
        await p.next(true);
        observation(f,n,start,'2',hasPath?'measure_path':'measure_duration');
    });
}
async function hot(shuffle){
    await runFixture({path:true,holdClose:'2'},async f=>{
        const p=f.player,random=Math.random;
        f.holds.set('2',gate());
        try{
            p.shuffle=shuffle;if(shuffle)Math.random=()=>0.999;
            await p.play([1,2,3,4,5,6].map(track),2);
            await until(()=>f.http.includes('2'),'previous worker did not start');
            for(const id of [4,5,6])assert(p.files.has(id+'-nq'),'missing prepared successor '+id);
            assert.deepStrictEqual(f.art.slice().sort(),['2','3','4','5','6']);
            const target=shuffle?'6':'4',job=f.workers.find(j=>j.id==='2');
            await until(()=>fs.existsSync(job.file+'.part'),'missing open writer');
            assert.strictEqual(p.items[p.nextIndex(true)].id,target);
            const n=f.ops.length,requests=f.http.length,start=now();
            await p.next(true);
            const observed=observation(f,n,start,target,shuffle?'hot_shuffle':'hot_next');
            assert.deepStrictEqual(observed.pre,['currentItemPath','listOfMainConnections']);
            assert.deepStrictEqual(observed.post,['playerState','currentItemTime','currentItemPath','playerState','currentItemTime','currentItemPath','listOfMainConnections']);
            assert(f.log.some(line=>line.includes('retained=true file=ready') && line.includes(' toPlayFileMs=')));
            assert.strictEqual(f.http.length,requests);assert.strictEqual(f.workers.filter(j=>j.id===target).length,1);
            assert(job.cancelled && !job.closed && fs.existsSync(job.file+'.part'),'ready playback waited for unrelated worker close');
            job.child.send({op:'close'});await until(()=>!fs.existsSync(path.dirname(job.file)),'cancelled directory survived close');
            for(const next of ['5',shuffle?'4':'6']){
                await p.next(true);assert.strictEqual(p.item().id,next);assert.strictEqual(f.http.filter(id=>id===next).length,1);
            }
            await p.previous();assert.strictEqual(p.item().id,'5');assert.strictEqual(f.workers.filter(j=>j.id==='5').length,1);
        }finally{Math.random=random;}
    });
}
async function early(shuffle){
    await runFixture({path:false,buttons:true},async f=>{
        const p=f.player,body=gate();f.holds.set('2',body);
        p.shuffle=shuffle;
        const playing=p.play([1,2,3].map(track),0);
        await until(()=>f.ops.some(op=>op.name==='configureButtonEventForwarding'),'forwarding never started');
        await until(()=>f.http.includes('2'),'audio prefetch waited for configureButtonEventForwarding');
        await playing;
        const n=f.ops.length,start=now(),next=p.next(true);
        await sleep(60);assert.strictEqual(p.state,'loading');
        assert.strictEqual(f.workers.filter(j=>j.id==='2').length,1);assert(!f.workers.find(j=>j.id==='2').cancelled);
        f.buttons.resolve();body.resolve();await next;
        const observed=observation(f,n,start,'2',shuffle?'early_shuffle':'early_next');
        assert(observed.pre.includes('currentItemTime'));assert(!observed.pre.includes('playerState'));
        assert(f.log.some(line=>line.includes('replacement=duration')));
        assert(f.log.some(line=>line.includes('retained=true file=pending')));
        assert.strictEqual(f.http.filter(id=>id==='2').length,1);
    });
}
async function superseded(){
    await runFixture({path:true},async f=>{
        const p=f.player,body=gate();f.holds.set('2',body);
        await p.play([1,2,3,4,5,6].map(track),2);
        await until(()=>f.http.includes('2'),'previous worker did not start');
        const previous=p.previous();await until(()=>p.item().id==='2' && p.state==='loading','previous not selected');
        // Let the stale foreground load join its worker before selecting a cached track.
        await sleep(15);
        const n=f.ops.length,start=now();await p.next(true);await previous;
        const job=f.workers.find(j=>j.id==='2');
        assert(!job.closed && !job.cancelled,'the useful previous download must survive');
        observation(f,n,start,'3','superseded_load');
        body.resolve();await p.prefetch(p.gen);assert.deepStrictEqual(f.frames.map(e=>e.id),['3','3']);
    });
}
if(process.argv[2]==='--worker')worker();
else (async()=>{
    await measure(true);await measure(false);
    if(process.argv[2]==='--measure')return;
    await hot(false);await hot(true);await early(false);
    const random=Math.random;
    try{Math.random=()=>0;await early(true);}finally{Math.random=random;}
    await superseded();
    console.log('PASS: HTTP/worker/addon latency, next three and previous, stable shuffle, late cancellation, early adoption, artwork and slow native buttons');
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
