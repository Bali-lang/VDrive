'use strict';
// Node 8.17. Real app, view, recorder, socket, daemon dispatcher and player state
// machine. Fixture boundaries are the catalogue input, SDK screen and media device.
const fs = require('fs'), path = require('path'), os = require('os');
const net = require('net'), assert = require('assert');
const base = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(__dirname, '../..');
const legacyPackage = process.argv[3] && path.resolve(process.argv[3]);
const ui = path.join(legacyPackage || path.join(base, 'app'), 'javascript');
const svc = path.join(base, 'service');
const { Recorder } = require(path.join(ui, 'kit/record'));
const { Display } = require(path.join(ui, 'kit/display'));
const view = require(path.join(ui, 'view'));
const kit = require.resolve(path.join(ui, 'kit/mgu'));
const reconnectTest = process.env.VK_FULLSCREEN_RECONNECT === '1';
let launchClient, currentLink;
if (reconnectTest) {
    const con=require.resolve(path.join(ui,'connection'));
    const Original=require(con).Connection;
    require.cache[con].exports={Connection:class extends Original {
        constructor(...args){super(...args);currentLink=this;}
    }};
}
const service = require(path.join(svc, 'daemon'));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'vkr-ui-'));
function removeFixture(dir) {
    fs.readdirSync(dir).forEach(name => {
        const file = path.join(dir, name);
        if (fs.lstatSync(file).isDirectory()) removeFixture(file); else fs.unlinkSync(file);
    });
    fs.rmdirSync(dir);
}
process.on('exit', () => removeFixture(temp));
const sock = path.join(temp, 'ctl');
process.env.MGU_VK_SOCKET = sock;
const one = {vk_id: '10_1', owner_id: 10, channel: 'Канал А', title: 'Первый', thumbnail:'fixture'};
const two = {vk_id: '10_2', owner_id: 10, channel: 'Канал А', title: 'Второй'};
const first = service.key(one.vk_id), second = service.key(two.vk_id);
let deferChannel = false, finishChannel, paginate = false;
const d = service.create({root:temp, wireguardInstalled:false, stopOtherPlayer:async()=>{}, player:{noSetuid:true, leaseFile:path.join(temp,'lease'), log:()=>{}},
    backend: async (method, args) => {
        if (method === 'catalog' && args.which === 'live') {
            return {items:[one,{vk_id:'10_3',owner_id:10,title:'Скоро в эфире',is_live:true,upcoming:true,playable:false},two]};
        }
        if (method === 'catalog' && deferChannel) return new Promise(resolve=>{finishChannel=resolve;});
        if (method === 'home' && args.cursor) throw new Error('Ошибка следующей страницы');
        if (method === 'home' && paginate) return {items:[one,two],next:'page2'};
        if (method === 'search' && args.q === 'Найти второй') return {items:[two]};
        if (method === 'home' || method === 'catalog') return {items:[one,two],next:null};
        throw new Error('Тестовая ошибка поиска');
    }});
const thumbDir = path.join(temp,'cache','thumbs');
fs.mkdirSync(path.join(temp,'cache'));
fs.mkdirSync(thumbDir);
fs.writeFileSync(path.join(thumbDir,first+'.rgba'),Buffer.alloc(320*180*4,255));
const commands = [], played = [];
const send = d.onLine.bind(d);
d.onLine = line => { commands.push(JSON.parse(line)); return send(line); };
// Run the production play, queue, stop and end-handler implementations.
// Substitute only network/media devices, and signal that audio services are ready.
d.readyResolve();
d.fetchVideo = async () => null;
const decoderStarts = [];
d.spawnYtdec = () => { decoderStarts.push({id:d.cur.id,rect:d.cur.rect,fill:d.cur.fill}); };
d.audio.enableButtons = () => {};
d.audio.play = async file => { played.push(path.basename(path.dirname(file))); };
d.audio.vodEnded=async (clock,current)=>current() && clock.total===60000 && clock.elapsed>=59900;
let state, frame, tick, back, onTouch, frameActions;
const nop = ()=>{}, logger = {info:nop, warn:console.warn, error:console.error};
const draw = view.draw;
view.draw = (cv, next, actions) => { state = next; frameActions = actions; return draw(cv,next,actions); };
const focusTest = process.env.VK_FOCUS_TEST === '1';
let focused = true, visible = true, nativeSettings = false, notifySkip, availability, appVisibility;
const viewEvents = {};
const neutral = {statusPushButtonSkip:'KEINE_AKTION'};
const ctx = {
    log:logger, settings:{get:nop,set:nop},
    signals:{watch:async(name,instance,fields)=>{if(fields.statusCarSpeed2)fields.statusCarSpeed2({speedVehicleCentreOfGravity:0});return {};},
        proxy:async(name,instance)=>{
            if(name==='de.bmw.infotainment.entertainment.mediasource.MediaSource')
                return {media:true,isAvailable:async()=>false};
            assert.strictEqual(name,'de.bmw.infotainment.controlelements.CenterStack');assert.strictEqual(instance,'1');return {getValue:async()=>neutral};
        },
        on:async(p,field,fn)=>{if(!p.media){assert.strictEqual(field,'statusPushButtonSkip');notifySkip=fn;}},
        onAvailable:async(p,fn)=>{if(p.media)fn(false);else{availability=fn;fn(true);}}
    },
    app:{on:(name,fn)=>{if(name==='changeVisibility') appVisibility=fn;}},
    ui:{comp:()=>({on:(name,fn)=>{viewEvents[name]=fn;}}), entry:{closed:false}, onClick:nop, onVisible:nop, open:nop, isVisible:name=>name==='VIEW' ? visible : nativeSettings, hasFocus:()=>focused, topScreen:()=>nativeSettings ? 'SETTINGS' : 'VIEW', image:(id,cv)=>{frame=cv;}},
    canvas(w,h){const cv = new Recorder(w,h); cv.own=true; cv.place={w:1920,h:720,scale:1.2,full:true}; return cv;},
    loop(name,fps,fn){tick=fn;}, onBack(fn){back=fn;}, onTouch(fn){onTouch=fn;}, spec:{version:'0.5.1'}
};
require.cache[kit]={id:kit,filename:kit,loaded:true,exports:{run:spec=>{launchClient=()=>spec.start(ctx);launchClient();}}};
const sleep = ms => new Promise(r=>setTimeout(r,ms));
// Diagnostics adds a code to the message and expands the details screen.
// Keep asserting the original error content while validating its full report.
function plainError(value) {return String(value || '').replace(/^\[[A-Z0-9_]+\]\s*/, '');}
function detailMessage() {
    const report=(state.diagnosticReports || []).find(r=>r.ref===state.detail.diagnosticRef);
    assert(report,'error detail keeps the structured diagnostic reference');
    assert.strictEqual(state.detail.text,report.details);
    return plainError(report.message);
}
async function until(pred) {
    const end=Date.now()+2500;
    while(!pred() && Date.now()<end) await sleep(4);
    assert(pred(), 'timed out');
}
let sequenceNumber = 0;
async function barrier() {
    const bytes = ++sequenceNumber;
    d.emit({ev:'cache',bytes:bytes});
    await until(()=>{tick();return state.cache.bytes===bytes;});
}
function naturalEnd() {
    d.onPlayerState('PLAYER_STATE_PLAY');
    d.onTime({elapsed:59900,total:60000});
    d.onPlayerState('PLAYER_STATE_STOP');
}
function playing(id) {
    return until(()=>{tick();return d.state==='playing' && state.player.state==='playing' && state.player.id===id;});
}
function press(key) {
    tick(); const target=frame.targets.find(t=>t.key===key);
    assert(target, 'missing ' + key); target.run(); tick();
}
async function main() {
    const server=net.createServer(c=>d.onClient(c));
    await new Promise(r=>server.listen(sock,r));
    if (legacyPackage) {
        assert.strictEqual(require(path.join(legacyPackage,'package.json')).version,'0.4.2');
        // The old UI also drives a cluster display. Keep this test on its local playback socket.
        const hud = require.resolve(path.join(ui,'hud'));
        require.cache[hud]={id:hud,filename:hud,loaded:true,exports:{attach:()=>({update:nop})}};
    }
    require(path.join(ui,'app'));
    tick(); await until(()=>{tick();return state.items.length===2;});
    if (reconnectTest) {
        press('video:'+first);await playing(first);
        const normal=d.cur.rect;
        press('player:fullscreen');await until(()=>d.playerFullscreen && d.cur.rect!==normal);
        const full=d.cur.rect;
        visible=false;appVisibility({visible:false});
        await until(()=>!d.videoOn);
        currentLink.close();await until(()=>!d.client);
        d.onMediaButton('next');await until(()=>d.state==='playing' && d.cur.id===second);
        assert.deepStrictEqual(decoderStarts[decoderStarts.length-1],{id:second,rect:full,fill:false});
        const before=commands.length;
        launchClient();
        await until(()=>{tick();return state.mode==='player' && state.player.id===second;});
        await barrier();
        assert(!d.videoOn);
        assert(!commands.slice(before).some(m=>m.cmd==='video' && m.on || m.cmd==='fill'));
        assert(!state.fullscreen);
        visible=true;appVisibility({visible:true});
        await until(()=>{tick();return d.videoOn && state.fullscreen;});
        assert.strictEqual(d.cur.rect,full);assert.strictEqual(played.length,2);
        back();tick();await until(()=>!d.playerFullscreen && d.cur.rect===normal);
        currentLink.close();await until(()=>!d.client);launchClient();
        await until(()=>{tick();return state.player.id===second;});
        assert.strictEqual(state.mode,'home');assert(!state.fullscreen);
        console.log('PASS closed IPC, daemon skips with no client, new hidden UI restores current player without enabling video, return uses same full rect, Back clears the session choice');
        server.close();process.exit(0);
    }
    if (legacyPackage) {
        press('video:'+first); await playing(first);
        const message=commands.find(m=>m.cmd==='play');
        assert.deepStrictEqual(message.queue,[first,second]); assert.strictEqual(message.items,undefined);
        assert.deepStrictEqual(d.queue,[first,second],'legacy queue at service IPC boundary');
        d.onMediaButton('next'); await playing(second);
        d.onMediaButton('previous'); await playing(first);
        assert.deepStrictEqual(played,[first,second,first]);
        console.log('UI 0.4.2 sent queue over its Unix socket; service played A, B, A');
        server.close(); process.exit(0);
    }
    if (focusTest) {
        for (const row of view.CATEGORIES) {
            const extra = view.MORE_CATEGORIES.indexOf(row[0]) >= 0;
            if (extra !== state.catsMore) press(extra ? 'category:more' : 'category:back');
            press('category:'+row[0]); await until(()=>{tick();return state.feedWhich===row[0] && state.items.length===(row[0]==='live' ? 3 : 2);});
            assert(commands.some(m=>m.cmd==='feed' && m.which===row[0]));
        }
        const activeLive=service.key('10_3');
        press('video:'+activeLive); assert(state.detail && state.detail.text.indexOf('ещё не началась')>=0);
        assert.strictEqual(d.cur,null);back();tick();
        press('video:'+first); await playing(first);
        assert.deepStrictEqual(d.queue,[first,second]);
        await d.onLine(JSON.stringify({cmd:'play',id:activeLive})); assert.strictEqual(d.cur.id,first);
        await send(JSON.stringify({cmd:'stop'}));await until(()=>{tick();return state.player.state==='idle';});back();tick();
        played.length=0;
        press('category:music'); await until(()=>{tick();return state.feedWhich==='music' && state.items.length===2;});
        press('video:'+first); await playing(first); await until(()=>!!availability);
        const normalRect=d.cur.rect;
        press('player:fullscreen');
        await until(()=>d.cur.rect!==normalRect);
        const fullRect=d.cur.rect, oldStarts=decoderStarts.length;
        const records = require('./center-stack.json');
        const sequence = [first,second,first,second,first];
        notifySkip(records[0]);
        for (let i=1;i<records.length;i+=2) {
            notifySkip(records[i]); notifySkip(records[i]); notifySkip(records[i+1]);
            await playing(sequence[(i+1)/2]);
        }
        assert.deepStrictEqual(played,sequence);
        assert.deepStrictEqual(decoderStarts.slice(oldStarts),sequence.slice(1).map(id=>({id,rect:fullRect,fill:false})),
            'each panel/steering next and previous opens its decoder in the selected viewport');
        assert(state.fullscreen);
        appVisibility({visible:false});await until(()=>!d.videoOn);
        d.onMediaButton('next');await playing(second);
        assert.strictEqual(decoderStarts[decoderStarts.length-1].rect,fullRect);
        assert(!d.videoOn);appVisibility({visible:true});await until(()=>d.videoOn);
        assert(state.fullscreen && d.cur.rect===fullRect,'HOME return restores the new playing track fullscreen');
        d.onMediaButton('previous');await playing(first);
        press('player:fullscreen');await until(()=>d.cur.rect===normalRect);
        const skipCount = ()=>commands.filter(m=>m.cmd==='next' || m.cmd==='previous').length;
        const pressNext = ()=>{notifySkip(records[1]);notifySkip(records[2]);};
        focused=false;pressNext();focused=true;
        visible=false;pressNext();visible=true;
        nativeSettings=true;pressNext();nativeSettings=false;
        appVisibility({visible:false});pressNext();appVisibility({visible:true});
        viewEvents.visible({visible:false});pressNext();viewEvents.visible({visible:true});
        viewEvents.focus({focus:false});pressNext();viewEvents.focus({focus:true});
        ctx.ui.entry.closed=true;pressNext();ctx.ui.entry.closed=false;
        availability(false);pressNext();availability(true);notifySkip(records[1]);notifySkip(records[2]);
        await barrier(); assert.strictEqual(skipCount(),4);
        await send(JSON.stringify({cmd:'next',id:second}));
        assert.strictEqual(d.cur.id,first);
        press('nav:settings');pressNext();await playing(second);
        assert.strictEqual(skipCount(),5);
        pressNext();await barrier();assert.strictEqual(d.cur.id,second);
        assert.strictEqual(d.opts.foregroundSkip,true);
        console.log('8 independent category routes, real panel/steering notifications and repeated presses through UI/Unix socket/daemon; hidden, unfocused, covered and stale events ignored.');
        server.close(); process.exit(0);
    }
    await until(()=>{tick();return !!state.thumbs[first];});
    assert(frame.images.has(state.thumbs[first].pid));
    console.log('thumbnail: cached 320x180 RGBA reached the visible card');
    press('video:'+first); await until(()=>d.state==='playing');
    await until(()=>{tick();return state.player.state==='playing';});
    assert.deepStrictEqual(d.queue,[first,second]);
    const ended = [], emit = d.emit.bind(d);
    d.emit = msg => {
        if (msg.ev === 'state' && msg.state === 'ended') ended.push(msg);
        emit(msg);
    };
    const normalRect=d.cur.rect;
    press('player:fullscreen');await until(()=>d.cur.rect!==normalRect);
    const eofRect=d.cur.rect;
    naturalEnd(); d.onPlayerState('PLAYER_STATE_STOP'); await playing(second);
    assert(state.fullscreen);assert.deepStrictEqual(decoderStarts[decoderStarts.length-1],{id:second,rect:eofRect,fill:false});
    assert.deepStrictEqual(played,[first,second]);
    assert(ended[0].endToken);
    const advances = () => commands.filter(m=>m.cmd==='advanceEnded');
    assert.deepStrictEqual(advances().map(m=>m.endToken),[ended[0].endToken]);
    d.emit(ended[0]); await barrier();
    assert.strictEqual(state.player.id,second); assert.strictEqual(state.player.state,'playing');
    await d.onLine(JSON.stringify({cmd:'advanceEnded',endToken:ended[0].endToken}));
    assert.deepStrictEqual(played,[first,second]);
    naturalEnd(); await until(()=>{tick();return state.player.state==='ended' && d.cur===null;});
    assert(!ended[ended.length-1].endToken);
    console.log('autoplay: A -> B once, stale EOF ignored while B plays, no next item after B');

    press('nav:settings'); press('autoplay:toggle'); press('nav:home'); press('video:'+first);
    await playing(first);
    d.emit(ended[0]); await barrier();
    assert.strictEqual(state.player.state,'playing'); assert.strictEqual(state.player.id,first);
    const beforeDisabled = advances().length;
    naturalEnd(); await until(()=>{tick();return state.player.state==='ended' && d.cur===null;});
    assert.deepStrictEqual(played,[first,second,first]);
    assert.strictEqual(advances().length,beforeDisabled);
    const disabledEnd = ended[ended.length-1];
    assert(disabledEnd.endToken);
    press('nav:settings'); press('autoplay:toggle');
    d.emit(disabledEnd); await barrier();
    assert.strictEqual(advances().length,beforeDisabled);
    await d.onLine(JSON.stringify({cmd:'stop'}));
    await d.onLine(JSON.stringify({cmd:'advanceEnded',endToken:disabledEnd.endToken}));
    assert.strictEqual(d.state,'idle'); assert.deepStrictEqual(played,[first,second,first]);
    console.log('autoplay off: no advance at EOF or on duplicate after re-enable, explicit stop cancels unused token');

    press('autoplay:toggle'); press('nav:home'); press('video:'+first); await playing(first);
    naturalEnd(); await until(()=>{tick();return state.player.state==='ended' && d.cur===null;});
    const oldQueueToken=ended[ended.length-1].endToken;
    const playReordered = d.onLine(JSON.stringify({cmd:'play',id:second,items:[second,first]}));
    await d.onLine(JSON.stringify({cmd:'advanceEnded',endToken:oldQueueToken})); await playReordered;
    await playing(second); assert.deepStrictEqual(d.queue,[second,first]);
    assert.deepStrictEqual(played,[first,second,first,first,second]);
    console.log('reordered queue: an earlier EOF cannot advance after the new play');


    press('nav:home'); press('video:'+first); await playing(first); press('player:channel');
    await until(()=>{tick();return state.mode==='channel' && state.items.length===2;});
    press('video:'+second); await playing(second);
    const sequence=[state.mode], handled=[];
    for(let i=0;i<5;i++) {handled.push(back());tick();sequence.push(state.mode);}
    assert.deepStrictEqual(sequence,['player','channel','player','home','home','home']);
    assert.deepStrictEqual(handled,[true,true,true,false,false]);
    assert.strictEqual(state.player.id,second); assert.strictEqual(state.player.state,'playing');
    console.log('back:',sequence.join(' -> '),'with Home yielding back to the host');

    deferChannel=true; press('mini:open'); press('player:channel'); await until(()=>!!finishChannel);
    const late=finishChannel; finishChannel=null;
    const staleId=commands.filter(c=>c.cmd==='feed' && c.which==='channel').pop().requestId;
    await d.search('Нет совпадений',true); await barrier();
    assert.strictEqual(state.mode,'search'); assert.strictEqual(state.query,'Нет совпадений');
    assert.strictEqual(plainError(state.error),'Тестовая ошибка поиска');
    assert.deepStrictEqual(state.items,[]); assert.strictEqual(state.next,''); assert.strictEqual(state.selectedId,null);
    assert.strictEqual(state.focus,'feed:retry');
    assert(!frame.targets.some(t=>t.key.indexOf('video:')===0 || t.key==='feed:details'));
    late({items:[one,two]}); await sleep(0); await barrier(); assert.deepStrictEqual(state.items,[]);
    await d.search('Найти второй',true); await barrier();
    assert.deepStrictEqual(state.items.map(i=>i.id),[second]); assert.strictEqual(state.error,'');
    console.log('phone search: error clears old cards and actions, late channel reply ignored, subsequent search selects only B');

    press('mini:open'); press('player:channel'); await until(()=>!!finishChannel);
    assert.strictEqual(state.loading,true);
    d.emit({ev:'feed',which:'channel',owner_id:10,items:[],error:'устаревший ответ',append:false,requestId:staleId});
    d.emit({ev:'error',msg:'Сообщение старой службы'}); await barrier();
    assert.strictEqual(state.loading,true); assert.strictEqual(state.error,'');
    assert.strictEqual(plainError(state.notice),'Сообщение старой службы');
    await d.failPlayback('Ошибка аудиоплеера'); await barrier();
    assert.strictEqual(plainError(state.notice),'Ошибка аудиоплеера'); assert.strictEqual(plainError(state.playError),'Ошибка аудиоплеера');
    assert.strictEqual(state.loading,true); assert.strictEqual(state.error,'');
    finishChannel({items:[one,two],next:null}); await sleep(0); await barrier();
    assert.strictEqual(state.mode,'channel'); assert.strictEqual(state.error,''); assert.strictEqual(state.loading,false);
    assert.deepStrictEqual(state.items.map(i=>i.id),[first,second]);
    console.log('channel: stale error for the same owner ignored, generic and audio errors shown, both requested cards rendered');

    finishChannel=null; press('feed:refresh'); await until(()=>!!finishChannel);
    const failedRequest=commands.filter(c=>c.cmd==='feed' && c.which==='channel').pop().requestId;
    d.emit({ev:'error',requestId:failedRequest,msg:'Ошибка запроса канала'}); await barrier();
    assert.strictEqual(plainError(state.error),'Ошибка запроса канала'); assert.strictEqual(state.loading,false);
    finishChannel({items:[two]}); await sleep(0); await barrier(); assert.deepStrictEqual(state.items,[]);
    finishChannel=null; press('feed:retry'); await until(()=>!!finishChannel);
    d.emit({ev:'feed',which:'channel',owner_id:10,append:false,error:'Ошибка службы 0.5.0',items:[]}); await barrier();
    assert.strictEqual(plainError(state.error),'Ошибка службы 0.5.0');
    finishChannel({items:[two]}); await sleep(0); await barrier();
    console.log('catalogue errors: matching requestId and legacy typed errors are both shown');

    paginate=true; press('nav:home'); press('feed:refresh');
    await until(()=>{tick();return state.items.length===2 && state.next==='page2' && !state.loading;});
    press('feed:more'); await until(()=>{tick();return plainError(state.error)==='Ошибка следующей страницы';});
    assert.deepStrictEqual(state.items.map(i=>i.id),[first,second]);
    const display=Object.create(Display.prototype);
    display.own=()=>true; display.place={scale:1.2,ox:0,oy:0,w:1920,h:720};
    display.barH=()=>0; display._repaint=nop; display.log=logger; display.onTouch=onTouch;
    function touch(phase,x,y) {display.pageTargets=frame.targets; display._touch(phase,x,y); tick();}
    function tapNotice() {
        const notice = frame.targets.find(t => t.key === 'notice:details');
        assert(notice, 'notice must have a tap target');
        const x = notice.x + notice.w / 2, y = notice.y + notice.h / 2;
        touch(1,x,y); touch(3,x,y);
    }
    // The redesigned notice has its own strip below the catalogue.
    tapNotice();
    assert.strictEqual(state.mode,'home'); assert.strictEqual(detailMessage(),'Ошибка аудиоплеера');
    back();tick();
    await sleep(6550); tick();
    const hits = frame.targets.filter(t=>500>=t.x && 500<t.x+t.w && 390>=t.y && 390<t.y+t.h).map(t=>t.key);
    assert.deepStrictEqual(hits,['video:'+first,'feed:error']);
    touch(1,500,390); touch(3,500,390);
    assert.strictEqual(state.mode,'home'); assert.strictEqual(detailMessage(),'Ошибка следующей страницы');
    back();tick(); touch(1,500,390);touch(3,220,260);
    assert.strictEqual(state.mode,'home');assert.strictEqual(state.detail,null);
    touch(1,500,260);touch(3,500,260); await playing(first);
    console.log('touch: notice strip opens and pagination error wins the card overlap, mismatched down/up does nothing, exposed card still plays');
    d.emit({ev:'time',elapsed:3500,total:60000});
    d.emit({ev:'error',scope:'playback',msg:'Уведомление поверх шкалы'}); await barrier();
    const seeks=()=>commands.filter(c=>c.cmd==='seek').length, seekCount=seeks();
    ctx.display={place:display.place};
    tapNotice(); await barrier();
    assert.strictEqual(detailMessage(),'Уведомление поверх шкалы');assert.strictEqual(seeks(),seekCount);
    back();tick();
    const hidden = ctx.canvas(1600,530), wake=[];
    draw(hidden,Object.assign({},state,{controlsVisible:false,notice:''}),Object.assign({},frameActions,{wakeControls:()=>wake.push('wake')}));
    const hiddenKeys=hidden.targets.filter(t=>t.key==='player:toggle' || t.key==='player:stop').map(t=>t.key);
    assert.deepStrictEqual(hiddenKeys,['player:toggle','player:stop']);
    display.pageTargets=hidden.targets; display.onTouch=null;
    const playedBefore=played.length;
    display._touch(1,220,260);display._touch(3,220,260);
    assert.deepStrictEqual(wake,['wake']);assert.strictEqual(played.length,playedBefore);
    console.log('touch: player notice opens without a seek, hidden video control targets only wake controls');

    server.close(); process.exit(0);
}
main().catch(e=>{console.error(e.stack);process.exit(1);});
