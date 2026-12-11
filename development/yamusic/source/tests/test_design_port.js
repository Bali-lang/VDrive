'use strict';
const assert = require('assert');
const Recorder = require('../kit/runtime/record').Recorder;
const View = require('../apps/maga_yamusic/view');

const item = {type:'track', id:'1', title:'Первый трек', artist:'Исполнитель', durationMs:180000};
const second = Object.assign({}, item, {id:'2', title:'Второй трек'});
const player = {state:'playing', item:item, total:180000, elapsed:60000, index:0,
    source:{codec:'flac', bitsPerSample:24, sampleRate:44100}};

function frame(mode, changes, actions) {
    const state = Object.assign({mode:mode, viewport:{w:1400,h:560}, connected:true,
        account:{connected:true}, player:player, queue:[item,second], items:[item,second],
        focus:'player:toggle', phase:0, quality:'lossless'}, changes);
    const cv = new Recorder(1400,560);
    const labels = [], fills = [], circles = [], strokes = [], surfaces = [];
    [['roundRect',surfaces], ['text',labels], ['fillRect',fills], ['circle',circles], ['strokeRoundRect',strokes]].forEach(pair => {
        const method = cv[pair[0]];
        cv[pair[0]] = function() {
            pair[1].push(Array.from(arguments));
            return method.apply(this, arguments);
        };
    });
    View.draw(cv, state, actions || {});
    return {surfaces, texts:labels.map(args=>args[0]), fills:fills, circles:circles, strokes:strokes,
        target:key=>cv.targets.find(t=>t.key===key)};
}

let waves = 0;
const home = frame('home', {likedCount:9}, {wave:()=>waves++});
assert(home.texts.includes('1:00') && home.texts.includes('-2:00'), 'BMW mini-player shows elapsed and remaining time');
assert(home.target('mini:open') && home.target('mini:previous') && home.target('mini:toggle') && home.target('mini:next'));
home.target('home:tile:0').run();
assert.strictEqual(waves,1,'My Wave card starts the personal radio');

let picked = -1;
const full = frame('player', {volume:{muted:true}}, {queueItem:index=>{picked=index;}});
assert(full.texts.includes('Очередь'));
assert(full.target('player:toggle').w>=64 && full.target('player:toggle').h>=64,'BMW transport button remains usable');
assert(full.texts.includes('ЗВУК BMW ВЫКЛЮЧЕН'));
assert(full.texts.includes('FLAC · Lossless · 24 бит · 44,1 кГц'));
full.target('player:queue:1').run();
assert.strictEqual(picked, 1);
const idleFocus = frame('player', {focus:''});
assert.strictEqual(full.strokes.length,idleFocus.strokes.length);
assert(full.surfaces.some(args=>args[5]==='#00000085'),'focused control casts a shadow');
for(const field of ['x','y','w','h'])assert.strictEqual(full.target('player:toggle')[field],idleFocus.target('player:toggle')[field]);

assert(frame('player', {player:Object.assign({}, player,
    {source:{codec:'mp3', bitrateKbps:320, measuredBitrateKbps:191.8}})}).texts.includes('MP3 · 192 кбит/с'));
const pending = frame('player', {waveStarting:true});
assert(pending.texts.includes('Подбираем музыку…') && !pending.target('wave'));
let retried = false;
const failed = frame('player', {player:{state:'error', error:'Ошибка загрузки'}}, {wave:()=>{retried=true;}});
assert(failed.texts.includes('Ошибка загрузки') && failed.texts.includes('Повторить'));
failed.target('wave').run();
assert(retried);
assert(frame('settings').texts.includes('FLAC / MP3 ›'));
console.log('PASS: BMW mini-player and collection action, queue, native focus, mute, current quality, Wave loading and retry');
