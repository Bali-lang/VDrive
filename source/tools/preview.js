'use strict';
// Real Canvas rendering of the app. Every preview carries an explicit demo label.
const fs = require('fs'), path = require('path');
const root = path.resolve(__dirname, '..');
const Canvas = require(path.join(root, 'kit/runtime/canvas')).Canvas;
const {fillPlacement,drawBMWColumn} = require(path.join(root,'kit/runtime/display'));
const view = require(path.join(root, 'apps/maga_vkvideo/view'));
const dir = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, 'dist/preview');
if (!fs.existsSync(dir)) fs.mkdirSync(dir);
const noop = () => {};
const actions = {};
['nav', 'musicMix', 'category', 'play', 'search', 'retry', 'back', 'library', 'page', 'seek', 'toggle', 'restart', 'favorite', 'stop',
    'openPlayer', 'channel', 'phone', 'authStart', 'authCancel', 'authCode', 'logout', 'quality', 'network',
    'clearCache', 'details', 'message', 'detailPage', 'messagePage', 'fullscreen', 'wakeControls', 'moveTiles', 'more', 'allowMotion', 'zoom'].forEach(key => { actions[key] = noop; });
const titles = ['Большое путешествие по побережью: дороги, города и новые открытия',
    'Как устроен гибридный двигатель BMW', 'Места, куда хочется вернуться', 'Музыка для дальней дороги'];
const colors = [['#244861', '#b9987c', '#557481'], ['#203857', '#6087b3', '#30455d'],
    ['#35585d', '#c6b18d', '#748a6b'], ['#423654', '#aa819b', '#6b526e']];
const images = {};
function artwork(i) {
    const c = new Canvas(320, 180), palette = colors[i];
    c.gradientRect(0, 0, 320, 180, [[0, palette[0]], [1, palette[1]]]);
    c.circle(250, 44, 23, '#f5d6a0');
    c.quad([[0, 142], [95, 52], [185, 145], [255, 79], [320, 130], [320, 180], [0, 180]], palette[2]);
    c.quad([[128, 180], [188, 114], [208, 114], [215, 180]], '#182739');
    c.line(174, 175, 197, 122, 2, '#eadfc7');
    c.text('VK', 18, 30, 20, '#ffffff', { literal: true, font: 'bold' });
    return c;
}
const items = titles.map((title, i) => {
    const id = 'demo000000' + i; images[8 + i] = artwork(i);
    return { id, title, channel: i === 0 ? 'Путешествия · демо-канал' : 'Демо-канал VK Видео', owner_id: -42,
        duration_s: 600 + i * 484, thumbnail: 'demo-only', meta: ['Демо'] };
});
const thumbs = {}; items.forEach((item, i) => { thumbs[item.id] = { pid: 8 + i }; });
const base = { mode: 'home', feedWhich: 'home', connected: true, loading: false, page: 0, query: '',
    items, thumbs, account: { connected: false, network: 'direct' }, auth: { state: 'signed_out' },
    positions: { demo0000000: { ms: 124000, total: 600000, done: false }, demo0000002: { ms: 1500000, total: 1568000, done: true } },
    player: { state: 'idle' }, currentItem: items[0], elapsed: 124000, total: 600000, moving: false,
    videoVisible: false, focus: 'video:demo0000000', quality: '480', libraryWhich: 'history',
    favorites: {}, cache: { bytes: 156800000 }, demo: true, version: 'preview' };
const longError = 'VK не ответил. Проверьте подключение к интернету и повторите запрос. ' +
    'Если видео по-прежнему недоступно, попробуйте другое подключение в настройках. '.repeat(8);
const playing = { state: 'playing', id: items[0].id, title: items[0].title, buffering: false };
const authUrl = 'https://qr.vk.ru/ca?q=DEMO_ONLY_NOT_A_LOGIN_' + '1234567890'.repeat(8);
const scenarios = {
    home: {},
    music: {feedWhich:'music',focus:'category:music',items:items.map((item,i)=>Object.assign({},item,{
        title:['Концерт в студии','Музыка кино','Гитара · акустика','Джазовый квартет'][i],channel:'Демо-канал · Музыка'
    }))},
    mix: {feedWhich:'music_mix',focus:'music:mix'},
    search: { mode: 'search', feedWhich: 'search', query: 'Путешествия по России', focus: 'search:input' },
    'search-empty': { mode: 'search', feedWhich: 'search', items: [], focus: 'empty:search' },
    'search-not-found': { mode: 'search', feedWhich: 'search', query: 'Демо-запрос', items: [] },
    loading: { loading: true, items: [] },
    error: { items: [], error: longError, focus: 'feed:retry' },
    'append-error': { error: 'Не удалось загрузить следующую страницу. Повторите запрос.', next: 'demo' },
    disconnected: { connected: false, items: [], error: 'Нет связи с приложением. Подключение восстановится автоматически, затем повторите запрос.' },
    subscriptions: { mode: 'subscriptions', feedWhich: 'subscriptions', account: { connected: true, name: 'Демо-профиль', network: 'direct' } },
    'subscriptions-signed-out': { mode: 'subscriptions', feedWhich: 'subscriptions', items: [], error: 'Войдите в VK, чтобы открыть этот раздел.', focus: 'feed:signin' },
    library: { mode: 'library', feedWhich: 'history', focus: 'library:history' },
    favorites: { mode: 'library', feedWhich: 'favorites', libraryWhich: 'favorites', focus: 'library:favorites' },
    'watch-later': { mode: 'library', feedWhich: 'watch_later', libraryWhich: 'watch_later', focus: 'library:watch_later' },
    'library-empty': { mode: 'library', feedWhich: 'favorites', libraryWhich: 'favorites', items: [] },
    channel: { mode: 'channel', feedWhich: 'channel', channelTitle: 'Путешествия · демо-канал', ownerId: -42, focus: 'channel:back' },
    player: { mode: 'player', player: playing, videoVisible:true, focus: 'player:toggle' },
    'player-fullscreen': { mode: 'player', player: playing, fullscreen: true, focus: 'player:fullscreen' },
    'player-fullscreen-paused': { mode: 'player', videoVisible:true, player: Object.assign({}, playing, { state: 'paused' }), fullscreen: true, focus: 'player:toggle' },
    'player-fullscreen-hidden': { mode: 'player', player: playing, fullscreen: true, controlsVisible: false, videoVisible: true },
    'player-fill': {mode:'player',player:playing,fullscreen:true,videoFill:true,videoVisible:true,focus:'player:zoom'},
    'player-scrub': {mode:'player',player:playing,fullscreen:true,scrubMs:435000,videoVisible:true,focus:'player:seek'},
    'home-scrolled': { offset:5,selectedId:'demo0000008',focus:'video:demo0000008',next:'demo-cursor',
        items:Array.from({length:12},(_,i)=>Object.assign({},items[i%4],{id:'demo'+String(i).padStart(7,'0')})) },
    'player-paused': { mode: 'player', videoVisible:true, player: Object.assign({}, playing, { state: 'paused' }), focus: 'player:toggle' },
    'player-audio': { mode: 'player', player: playing, moving: true, focus: 'player:toggle' },
    preparing: { mode: 'player', player: Object.assign({}, playing, { state: 'preparing', pct: 37 }), elapsed: 0, total: 0 },
    buffering: { mode: 'player', player: Object.assign({}, playing, { buffering: true }), focus: 'player:toggle' },
    'player-error': { mode: 'player', player: Object.assign({}, playing, { state: 'error' }), playError: 'VK не разрешил воспроизведение. Проверьте доступ к этому видео.', focus: 'player:toggle' },
    'background-audio': { player: playing, focus: 'mini:open' },
    profile: { mode: 'profile', focus: 'auth:start' },
    account: { mode: 'profile', focus: 'auth:start' },
    'profile-qr': { mode: 'profile', auth: { state: 'waiting', url: authUrl }, authRemaining: 154, focus: 'auth:cancel' },
    'profile-code': { mode: 'profile', auth: { state: 'code_required', url: authUrl }, authRemaining: 83, focus: 'auth:code' },
    'profile-expired': { mode: 'profile', auth: { state: 'expired' }, focus: 'auth:start' },
    'profile-error': { mode: 'profile', auth: { state: 'error', error: 'VK не подтвердил вход. Аккаунт ещё не подключён. Повторите после восстановления связи.' }, focus: 'auth:start' },
    'profile-signed-in': { mode: 'profile', auth: { state: 'signed_in', name: 'Демо-профиль' }, account: { connected: true, name: 'Демо-профиль', network: 'direct' }, focus: 'profile:subscriptions' },
    phone: { mode: 'phone', remote: { url: 'http://192.168.1.10:8094/demo' }, remoteRemaining: 503, remoteUntil: 1, focus: 'phone:refresh' },
    'phone-expired': { mode: 'phone', remote: { url: 'http://192.168.1.10:8094/demo' }, remoteRemaining: 0, remoteUntil: 1, focus: 'phone:refresh' },
    settings: { mode: 'settings', focus: 'quality:480' },
    'settings-passenger': {mode:'settings',allowVideoInMotion:true,focus:'motion:allow',cache:{bytes:156800000,free:8*1073741824}},
    'passenger-video': {mode:'player',moving:true,allowVideoInMotion:true,videoVisible:true,player:playing,focus:'player:toggle'},
    'settings-error': { mode: 'settings', cache: { error: 'Нет ответа. Повторите очистку.' }, focus: 'cache:clear' },
    details: { detail: { title: 'О видео', text: titles[0] + '\n\nПутешествия · демо-канал\n\n' + longError, page: 0 }, focus: 'detail:close' }
};
Object.keys(scenarios).forEach(name => {
    const state = Object.assign({}, base, scenarios[name]);
    const spec=JSON.parse(fs.readFileSync(path.join(root,'apps/maga_vkvideo/app.json'),'utf8')).screens[0];
    const pl=fillPlacement({w:1920,h:720},spec.contentLeft,spec.safeLeft || 0);
    const width=Math.ceil((pl.w-pl.ox)/pl.scale);
    const cv=new Canvas(width,pl.pageHeight);
    cv.xf=()=>cv;
    cv.own = true; cv.place = pl; cv.targets = [];
    cv.target = (x, y, w, h, run, key) => { cv.targets.push({ x, y, w, h, key }); };
    cv.picture = (pid, x, y, w, h) => { const src = images[pid]; if (src) cv.drawImage(src.d, src.w, src.h, x, y, w, h); };
    cv.video = (id,x,y,w,h) => {
        const src=images[8],scale=(state.videoFill ? Math.max : Math.min)(w/src.w,h/src.h),iw=src.w*scale,ih=src.h*scale;
        const frame=new Canvas(Math.round(w),Math.round(h));
        frame.drawImage(src.d,src.w,src.h,(w-iw)/2,(h-ih)/2,iw,ih);
        cv.drawImage(frame.d,frame.w,frame.h,x,y,w,h);
    };
    view.draw(cv, state, actions);
    const frame=new Canvas(pl.w,pl.h);
    frame.clear('#06080c');
    frame.drawImage(cv.d,cv.w,cv.h,state.fullscreen ? 0 : pl.ox,pl.oy,cv.w*pl.scale,cv.h*pl.scale);
    if(!cv.fullscreenVideo) drawBMWColumn(frame,pl.touchX,pl.h,spec.bg);
    fs.writeFileSync(path.join(dir,name+'.png'),frame.png());
    cv.targets.forEach(t => {
        const x=t.x*pl.scale+pl.ox, y=t.y*pl.scale+pl.oy;
        const right=x+t.w*pl.scale, bottom=y+t.h*pl.scale;
        if(view.carousel(state) && (/^video:/.test(t.key)||t.key==='feed:more') && (right<=pl.touchX || x>=pl.w))return;
        if(x<pl.touchX-1 || y< -1 || right>pl.w+1 || bottom>pl.h+1)throw Error(name+': target outside touch area: '+t.key);
        if(state.fullscreen && t.key==='player:seek' && state.controlsVisible!==false){
            const bar=view.seekBar(state,pl);
            if(Math.abs(x-bar.x*pl.scale)>1 || Math.abs(right-(bar.x+bar.w)*pl.scale)>1)throw Error('fullscreen seek target differs from drawn bar');
        }
    });
});
console.log(Object.keys(scenarios).length + ' demo previews: ' + dir);
