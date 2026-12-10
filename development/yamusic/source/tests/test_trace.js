'use strict';
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path'),EventEmitter=require('events');
const T=require('../service/trace'),sink=require('../service/trace_sink'),Watch=require('../apps/maga_yamusic/trace_watch');
const create=require('../service/daemon').create,U=require('../service/util'),report=require('../service/playback_report');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'yadrive-trace-')),packets=[];
const secret='fixture_private_secret',url='https://cdn.invalid/file?token='+secret;
function parse(text){return text.trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));}
function rows(text){return parse(text).reduce((a,p)=>a.concat(p.events),[]);}
async function run(){
    assert(fs.readFileSync(path.join(__dirname,'../service/trace.js')).equals(fs.readFileSync(path.join(__dirname,'../apps/maga_yamusic/trace.js'))));
    const trace=new T.Trace({version:'0.6.13',write:text=>packets.push(text)});
    const error=Object.assign(new Error(url),{code:'AUDIO_BUSY'});error.stack='Error: '+url+'\n at run (/private/'+secret+'/native_player.js:31:5)\n at '+url;
    trace.record('failure',{command:'play',gen:3,track:'42',token:secret,url,account:{password:secret},state:url,code:'AUDIO_BUSY'},error);
    await trace.flush();let text=packets.join('\n');
    assert(!text.includes(secret)&&!text.includes('https:')&&!text.includes('/private/'));
    assert.deepStrictEqual(parse(text)[0].events[0].error.frames,['native_player.js:31:5']);
    trace.record('failure',{code:'AUDIO_BUSY'},error);
    for(let i=0;i<10000;i++)trace.record('action',{command:'next',gen:i});
    assert.strictEqual(trace.rows.length,32);await trace.close();assert(parse(packets[1])[0].dropped>9900);
    assert(parse(packets[1])[0].events.some(row=>row.event==='failure'),'rapid inputs do not evict the failure');
    // Forged JSON in an old SDK log cannot smuggle text into an exported report.
    const forged=JSON.parse(packets[0]);forged.events[0].data.password=secret;forged.events[0].error.frames.push(url);
    assert(!JSON.stringify(T.sanitizePacket(forged)).includes(secret));
    const state=path.join(root,'state');fs.mkdirSync(state);const writer=sink.create(state,{maxBytes:1400});
    for(let i=0;i<30;i++)await writer(packets[0]);
    const files=fs.readdirSync(state);assert.strictEqual(files.length,3);
    files.forEach(n=>{const s=fs.statSync(path.join(state,n));assert(s.size<=1400);assert.strictEqual(s.mode&0o777,0o600);});
    const target=path.join(root,'unrelated');fs.writeFileSync(target,'untouched');
    U.remove(path.join(state,'playback-diag.jsonl'));fs.symlinkSync(target,path.join(state,'playback-diag.jsonl'));
    await writer(packets[0]).then(()=>assert.fail('symlink accepted'),()=>{});assert.strictEqual(fs.readFileSync(target,'utf8'),'untouched');
    fs.unlinkSync(path.join(state,'playback-diag.jsonl'));
    const failed=new T.Trace({write:()=>{throw Error(secret);}});failed.record('failure',{},error);await failed.close();
    const app=new EventEmitter(),proc=new EventEmitter(),out=[];let fatalPolicy=0;
    proc.on('uncaughtException',()=>fatalPolicy++);proc.on('unhandledRejection',()=>{});
    const watch=Watch.watch({app,spec:{version:'0.6.13'},log:{info:t=>out.push(t)}},()=>({state:'playing',gen:7,visible:false,background:true}),{processObject:proc});
    proc.emit('uncaughtException',error);assert.strictEqual(fatalPolicy,1,'original fatal policy still runs');
    app.emit('shutdown');assert(out.some(t=>t.includes('mainapp')));assert(!out.join('').includes(secret));
    await watch.close();assert.strictEqual(proc.listenerCount('uncaughtException'),1);assert.strictEqual(app.listenerCount('shutdown'),0);
    const noPolicy=new EventEmitter(),observer=Watch.watch({app:new EventEmitter(),log:{}},()=>({}),{processObject:noPolicy});
    assert.strictEqual(noPolicy.listenerCount('uncaughtException'),0);await observer.close();
    // Actual daemon failure persists stage/code before a restart and does not change player behavior.
    U.write(path.join(state,'account.json'),{uid:'99',access_token:secret,plus:true,expires_at:Date.now()+100000});
    const audio={connId:7,pathKnown:true,init:async()=>{},release:async()=>{},dropLeftovers:async()=>{},play:async()=>{throw error;}};
    const options={root,noSetuid:true,engine:'native',audio,log:()=>{},backend:async(method,args)=>{
        if(method==='download'){fs.writeFileSync(args.path,'ID3 fixture');return {bytes:11,durationMs:180000,source:{codec:'mp3'}};}throw Error(method);
    }};
    let daemon=create(options);
    await daemon.handle({cmd:'play',items:[{id:'42',type:'track',title:secret,cover:url,available:true,durationMs:180000}],index:0});
    assert.strictEqual(daemon.player.state,'error');await daemon.close();
    const saved=fs.readFileSync(path.join(state,'playback-diag.jsonl'),'utf8');
    assert(rows(saved).some(e=>e.event==='failure'&&e.error.code==='AUDIO_BUSY'));
    assert(rows(saved).some(e=>e.data.stage==='connect'));assert(!saved.includes(secret));
    daemon=create(options);await daemon.close();const restarted=rows(fs.readFileSync(path.join(state,'playback-diag.jsonl'),'utf8'));
    assert(restarted.filter(e=>e.event==='start').length>=2);
    // A broken diagnostic device cannot stall the normal service shutdown.
    daemon=create(Object.assign({},options,{diagnosticWrite:()=>new Promise(()=>{})}));
    const start=Date.now();await daemon.close();assert(Date.now()-start<1000);
    const oap=path.join(root,'oap'),dir=path.join(oap,'oap_1');U.mkdir(path.join(dir,'source'));U.mkdir(path.join(dir,'data'));
    U.write(path.join(dir,'source/package.json'),{name:'maga_yamusic',version:'0.6.13'});
    fs.writeFileSync(path.join(dir,'data/maga_yamusic.log'),'INFO YAD_DIAG '+JSON.stringify(Object.assign({},forged,{component:'gui'}))+'\nRAW '+secret+'\n');
    U.mkdir(path.join(root,'current'));fs.writeFileSync(path.join(root,'current/daemon.js'),"const VERSION='0.6.13';");
    const result=report.collect({root,oapRoot:oap,procRoot:root,cgroupRoot:root});assert.strictEqual(result.serviceVersion,'0.6.13');
    assert(result.diagnostics.some(p=>p.component==='gui'));assert(result.diagnostics.some(p=>p.component==='service'));
    assert(!JSON.stringify(result).includes(secret));
    assert(report.tail('/proc/meminfo',16384).includes('MemTotal:'),'procfs zero-size file is read');
    const guiOut=[],guiApp=new EventEmitter(),h=require('./test_ui').harness({app:guiApp,spec:{version:'0.6.13'},log:{info:text=>guiOut.push(text),warn:()=>{}}});
    h.actions.searchSaved(secret);h.emit({ev:'player',state:'error',generation:50,item:{id:'42',title:secret},error:url});
    h.emit({ev:'error',cmd:'play',code:'AUDIO_BUSY',message:url});guiApp.emit('shutdown');h.close();
    const guiLog=guiOut.join('\n');assert(guiLog.includes('AUDIO_BUSY')&&guiLog.includes('mainapp')&&guiLog.includes('0.6.13'));
    assert(!guiLog.includes(secret)&&!guiLog.includes('https:'));
    console.log('PASS structured diagnostics: redaction, bounded buffers/rotation, SDK fatal policy, actual playback failure/restart, nonblocking shutdown and safe collector');
}
run().catch(e=>{console.error(e.stack);process.exitCode=1;}).then(()=>U.remove(root));
