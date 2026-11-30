'use strict';
// Reproduce a single PLAY notification inside playFile, before the opener resolves.
// Use the provider queue, app controller, actual audio lease and a local decoder FD.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const source = path.resolve(process.argv[2] || path.join(__dirname, '../..'));
const service = path.join(source, 'service');
const provider = require(path.join(service, 'daemon'));
const lease = require(path.join(service, 'audio_lease'));
const idle = require(path.join(service, 'idle_route'));
const { harness } = require('../test_ui');
const { model, row } = require('./idle/native-model');
const engine = require('./idle/native-engine')();

async function run(options) {
    const h = harness({settings:{autoplay:options.autoplay !== false}});
    const player = model(service, engine, 'own');
    const root = player.opts.cacheDir;
    const vkIds = options.chain ? ['1_1','1_2','1_3'] : ['1_1','1_2'];
    const videos = vkIds.map((id,i) => ({vk_id:id,title:'Video '+(i+1),duration_s:30,playable:true}));
    const ids = videos.map(video => provider.key(video.vk_id));
    const d = provider.create({root, wireguardInstalled:false, backend:async () => ({items:videos}),
        player:{cacheDir:root,noSetuid:true,keep:5,log:()=>{}}});
    const events = [], opens = [], playNotifications = [], finishes = [];
    let selectedSource = 'unavailable';
    const send = m => d.onLine(JSON.stringify(m));
    const notify = (key, value) => {
        idle.observe(d.opts,key,value);
        if (key === 'playerState') d.audio.h.state(value);
        if (key === 'currentItemTime') d.audio.h.time(value);
    };
    function tick(elapsed) {
        player.time = {elapsed,total:30000};
        notify('currentItemTime',player.time);
    }
    async function firstClock(file) {
        tick(1000);
        // The production identity check observes the playing file and FD asynchronously.
        for (let i=0; i<20 && d.audio.grant.lastPlayingFile!==file; i++)
            await new Promise(resolve => setImmediate(resolve));
        assert.strictEqual(d.audio.grant.lastPlayingFile,file);
    }
    async function stopAt(elapsed) {
        player.state = 'PLAYER_STATE_STOP';
        player.time = {elapsed,total:30000};
        notify('playerState',player.state);
        notify('playerState',player.state);
        await Promise.all(finishes);
    }
    function publish(rows) {
        player.publish(rows);
        lease.observe(d.opts,rows);
    }
    d.audio.cc = player.a.cc;
    d.audio.mp = player.a.mp;
    d.opts.routeNotifications = true;
    const radio = player.rows[0];
    let id = 6;
    publish(options.borrowed ? [radio,row(id,2)] : [radio]);
    const control = d.audio.cc.callMethod;
    d.audio.cc.callMethod = async (method,args) => {
        const reply = await control(method,args);
        if (method === 'disconnect') {
            publish([radio]);
            await engine.open(null);
        }
        if (method === 'connect') {
            if (player.rows.length > 1) return {amError:'E_ALREADY_EXISTS',mainConnectionID:id};
            publish([radio,row(++id,2)]);
            return {amError:'E_OK',mainConnectionID:id};
        }
        return reply;
    };
    player.onRequest = async file => {
        await player.playing(file);
        player.meta = [{key:'TITLE',value:{stringValue:'Video'}},{key:'ARTIST',value:{stringValue:'Channel'}}];
        opens.push(file);
        notify('currentItemPath',player.path);
        notify('currentItemMetadata',player.meta);
        playNotifications.push(d.ticking);
        notify('playerState',player.state);
        return {EntError:'OK'};
    };
    d.client = {write:line => {
        const e = JSON.parse(line);
        events.push(e);
        if (e.ev === 'foreground_focus')
            return send({cmd:e.ev,ticket:e.ticket,intent:e.intent,status:'unavailable'});
        if (e.ev === 'background_source')
            return send({cmd:e.ev,ticket:e.ticket,source:null,reason:selectedSource});
        h.emit(e);
    }};
    // Both files are already present. Video output and queue prefetch need no workers here.
    d.spawnYtdec = d.prepareQueueAudio = () => {};
    d.readyResolve();
    const finishVod = d.finishVod.bind(d);
    d.finishVod = function () {
        const result = finishVod.apply(null,arguments);
        finishes.push(result);
        return result;
    };
    try {
        ids.forEach(id => {
            const dir = path.join(root,id);
            fs.mkdirSync(dir);
            ['audio.m4a','video.h264','index.bin'].forEach(name => fs.writeFileSync(path.join(dir,name),name));
            fs.writeFileSync(path.join(dir,'meta.json'),JSON.stringify({duration_s:30,height:360,title:id}));
        });
        await send({cmd:'feed',which:'home'});
        h.press('video:'+ids[0]);
        await send(h.last('play'));
        assert.strictEqual(d.state,'playing',JSON.stringify(events.filter(e => e.ev==='error').map(e => e.msg)));
        assert.strictEqual(!!d.audio.grant.borrowed,options.borrowed);
        assert.deepStrictEqual(playNotifications,[false],'first PLAY was delivered while startAudio still awaited the file');
        await firstClock(opens[0]);
        if (options.latePlay) notify('playerState',player.state);
        if (options.indexed) {
            // The full AAC seek suffix has its own clock and a 120 s media origin.
            // The catalog entry is five seconds longer than the complete media.
            Object.assign(d.cur,{indexed:true,audioOrigin:120000,durationMs:155000,fullAudioMs:150000});
        }
        if (options.prefix) d.head = {ms:30000};
        tick(27800);
        tick(29553);
        if (options.indexed) assert.strictEqual(d.elapsed,149553);
        if (options.foreignSource) selectedSource = 'foreign';
        if (options.foreignFD) await engine.open(player.first,'foreign');
        if (options.userSeek) await send({cmd:'seek',id:ids[0],ms:12000});
        await stopAt(options.shortStop ? 28000 : 29999);
        const ended = events.filter(e => e.ev==='state' && e.state==='ended');
        if (options.expectedState) {
            assert.strictEqual(d.state,options.expectedState);
            assert.strictEqual(ended.length,0);
            assert.strictEqual(h.commandsOf('advanceEnded').length,0);
            assert.strictEqual(opens.length,1);
            return;
        }
        assert.strictEqual(ended.length,1,'own full VOD reached native EOF; state='+d.state+
            ', displayed='+d.elapsed+'/'+d.total+', native='+player.time.elapsed+'/'+player.time.total);
        assert(ended[0].endToken,'verified EOF authorizes the current successor');
        const commands = h.commandsOf('advanceEnded');
        assert.strictEqual(commands.length,options.autoplay === false ? 0 : 1);
        if (commands.length) {
            await send(commands[0]);
            await send(commands[0]);
            assert.strictEqual(d.state,'playing');
            assert.strictEqual(d.cur.id,ids[1]);
            assert.strictEqual(opens.length,2);
            assert.notStrictEqual(opens[1],opens[0]);
            if (options.chain) {
                await firstClock(opens[1]);
                tick(29553);
                await stopAt(29999);
                const next = h.commandsOf('advanceEnded');
                assert.strictEqual(next.length,2);
                assert.notStrictEqual(next[1].endToken,next[0].endToken);
                await send(next[1]);
                await send(next[1]);
                assert.strictEqual(d.cur.id,ids[2]);
                assert.deepStrictEqual(playNotifications,[false,false,false]);
                await firstClock(opens[2]);
                tick(29553);
                await stopAt(29999);
                assert.strictEqual(d.state,'ended');
                assert.strictEqual(h.commandsOf('advanceEnded').length,2);
                assert.strictEqual(opens.length,3);
                const endings = events.filter(e => e.ev==='state' && e.state==='ended');
                assert.deepStrictEqual(endings.map(e=>e.id),ids);
                assert.strictEqual(endings[2].endToken,undefined);
            }
        } else {
            assert.strictEqual(d.state,'ended');
            assert.strictEqual(opens.length,1);
        }
    } finally {
        if (options.foreignFD) await engine.open(null,'foreign');
        await d.stop('idle');
        if (d.opts.borrowClosing) await d.opts.borrowClosing;
        await player.dispose();
    }
}
(async () => {
    await engine.ready;
    const cases = [
        ['early-play-borrowed',{borrowed:true}],
        ['early-play-fresh',{borrowed:false}],
        ['three-consecutive-files',{borrowed:true,chain:true}],
        ['autoplay-off',{borrowed:true,autoplay:false}],
        ['indexed-early-play',{borrowed:true,indexed:true}],
        ['indexed-catalog-duration',{borrowed:true,indexed:true,latePlay:true}],
        ['indexed-mid-file',{borrowed:true,indexed:true,latePlay:true,shortStop:true,expectedState:'paused'}]
    ];
    for (const veto of ['shortStop','foreignSource','foreignFD','userSeek','prefix'])
        cases.push([veto,{borrowed:true,[veto]:true,expectedState:'playing'}]);
    const selected = cases.filter(entry => !process.argv[3] || entry[0]===process.argv[3]);
    assert(selected.length,'unknown VOD test case');
    for (const entry of selected) {
        await run(entry[1]);
        console.log('PASS VOD autoplay '+entry[0]);
    }
})().catch(e => {console.error(e.stack || e);process.exitCode=1;}).then(() => engine.close());
