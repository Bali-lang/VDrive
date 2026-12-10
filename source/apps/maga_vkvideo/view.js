'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
const QR = require('./qrcodegen');
const C = { bg: '#06080c', panel: '#10141b', raised: '#1b212b', blue: '#0a7cff',
    active: '#0e2c52', text: '#f5f7fa', dim: '#97a1b0', muted: '#4f5866', green: '#4fe0a8', red: '#ff6b6b', amber: '#ffc56b',
    ring: '#5fb2ff', glow: '#0a7cff55', edge: '#ffffff12', sky: '#7cc4ff' };
// Shared surfaces: soft vertical gradients read as depth on the MGU panel.
const G = { card: [[0, '#171c25'], [1, '#0f131a']], cardHi: [[0, '#13335c'], [1, '#0c1c33']],
    primary: [[0, '#3593ff'], [1, '#0067e6']], raised: [[0, '#1e2531'], [1, '#151a23']], off: [[0, '#0e1218'], [1, '#0b0e13']] };
function focusRing(cv, x, y, w, h, r) {
    cv.strokeRoundRect(x - 5, y - 5, w + 10, h + 10, r + 5, 4, C.glow);
    cv.strokeRoundRect(x - 2, y - 2, w + 4, h + 4, r + 2, 2.5, C.ring);
}
const TEXT = { literal: true }, BOLD = { literal: true, font: 'bold' };
const NAV = [['home', 'Главная'], ['search', 'Поиск'], ['subscriptions', 'Подписки'],
    ['library', 'Медиатека'], ['profile', 'Профиль'], ['settings', 'Настройки']];
const CATEGORIES = [['music', 'Музыка'], ['tv', 'Телеканалы'], ['home', 'Для вас'], ['kids', 'Детям'],
    ['movies', 'Фильмы и сериалы'], ['shows', 'Шоу'], ['sport', 'Спорт'], ['live', 'Трансляции']];
// Five main categories stay on screen; the rest live behind «Ещё» so every button is tall enough to touch.
const MAIN_CATEGORIES = ['home', 'music', 'movies', 'kids', 'live'], MORE_CATEGORIES = ['tv', 'shows', 'sport'];
const LIBRARY = [['history', 'История · авто', 256], ['favorites', 'Избранное · авто', 304],
    ['vk_history', 'История VK', 256], ['watch_later', 'Смотреть позже', 324], ['mine', 'Мои видео', 246]];
// Three visible library tabs; history and saved each switch between two feeds with chips.
const LIBRARY_TABS = [['history', 'История', ['history', 'vk_history'], ['На авто', 'VK']],
    ['saved', 'Сохранённое', ['favorites', 'watch_later'], ['Избранное', 'Позже']], ['mine', 'Мои видео', ['mine'], []]];
const PRIVATE = ['subscriptions', 'vk_history', 'watch_later', 'mine'];
function clock(ms) {
    const n = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    return (n >= 3600 ? Math.floor(n / 3600) + ':' + String(Math.floor(n / 60) % 60).padStart(2, '0') : Math.floor(n / 60)) + ':' + String(n % 60).padStart(2, '0');
}
const MONTHS = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
// Publish date for tiles: relative while fresh, then a short calendar date.
function published(seconds, now) {
    const t = Number(seconds) * 1000; if (!(t > 0)) return '';
    const d = new Date(t), today = new Date(now || Date.now()); today.setHours(0, 0, 0, 0);
    const days = Math.floor((today - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000);
    if (days < 0) return '';
    if (days === 0) return 'сегодня'; if (days === 1) return 'вчера';
    if (days < 7) return days + (days < 5 ? ' дня' : ' дней') + ' назад';
    if (days < 28) { const w = Math.floor(days / 7); return w + (w === 1 ? ' неделю' : ' недели') + ' назад'; }
    return d.getDate() + ' ' + MONTHS[d.getMonth()] + (d.getFullYear() !== today.getFullYear() ? ' ' + d.getFullYear() : '');
}
function fit(cv, text, size, width, options) {
    text = String(text || '');
    const opts = options || BOLD;
    if (cv.textWidth(text, size, opts) <= width) return text;
    const chars = Array.from(text);
    let lo = 0, hi = chars.length;
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (cv.textWidth(chars.slice(0, mid).join('') + '…', size, opts) <= width) lo = mid;
        else hi = mid - 1;
    }
    return chars.slice(0, lo).join('').trim() + '…';
}
// Every line is retained. A long unbroken URL or word also wraps; callers can page the result.
function wrap(cv, text, size, width, options) {
    const lines = [], opts = options || TEXT;
    String(text || '').replace(/\r/g, '').split('\n').forEach(paragraph => {
        let line = '';
        paragraph.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '').split(/\s+/).filter(Boolean).forEach(word => {
            if (line && cv.textWidth(line + ' ' + word, size, opts) > width) { lines.push(line); line = ''; }
            if (cv.textWidth(word, size, opts) > width) {
                Array.from(word).forEach(ch => {
                    if (line && cv.textWidth(line + ch, size, opts) > width) { lines.push(line); line = ''; }
                    line += ch;
                });
            } else line += (line ? ' ' : '') + word;
        });
        lines.push(line);
    });
    return lines;
}
function block(cv, text, x, y, size, width, color, max, options, leading) {
    const lines = wrap(cv, text, size, width, options), show = lines.slice(0, max);
    if (lines.length > max && show.length) show[show.length - 1] = fit(cv, show[show.length - 1] + '…', size, width, options);
    show.forEach((line, i) => cv.text(line, x, y + i * (leading || size + 7), size, color, options || TEXT));
    return lines;
}
function target(cv, x, y, w, h, run, key, r, turn) {
    if (cv.own && cv.target) cv.target(x, y, w, h, run, key, r || 12, turn);
}
function button(cv, s, key, label, x, y, w, run, options) {
    const o = options || {}, h = o.h || 54, focused = s.focus === key && !o.disabled;
    if (o.nav) {
        if (o.selected) { cv.card(x + 6, y + 2, w - 12, h - 4, 14, G.primary); cv.strokeRoundRect(x + 6, y + 2, w - 12, h - 4, 14, 1, '#ffffff30'); }
        if (focused) focusRing(cv, x + 6, y + 2, w - 12, h - 4, 14);
    } else {
        cv.card(x, y, w, h, 14, o.disabled ? G.off : o.primary ? G.primary : o.selected ? G.cardHi : G.raised);
        if (!o.disabled) cv.strokeRoundRect(x, y, w, h, 14, 1, o.primary ? '#ffffff30' : o.selected ? '#5fb2ff55' : C.edge);
        if (focused) focusRing(cv, x, y, w, h, 14);
    }
    const opts = { literal: true, align: 'center', font: o.primary || o.selected || focused ? 'bold' : 'regular' };
    cv.text(fit(cv, label, o.size || 24, w - 22, opts), x + w / 2, y + h / 2 + (o.size || 24) * 0.36,
        o.size || 24, o.disabled ? C.dim : o.nav && !o.selected && !focused ? C.dim : C.text, opts);
    if (!o.disabled) target(cv, x - (o.targetDX || 0), y - (o.targetDY || 0), w, h, run, key);
}
function screenW(cv) { return Math.max(1600, (cv.place && cv.place.scale > 0 && (cv.place.w - (cv.place.ox || 0)) / cv.place.scale) || 0); }
// Own VDrive mark: a play shape inside a road-like chevron, not the VK logo.
function logo(cv, x, y) {
    cv.card(x, y, 56, 52, 14, G.primary);
    cv.strokeRoundRect(x, y, 56, 52, 14, 1, '#ffffff38');
    cv.quad([[x + 21, y + 14], [x + 21, y + 38], [x + 40, y + 26], [x + 21, y + 14]], '#ffffff');
    cv.line(x + 12, y + 44, x + 20, y + 10, 3, '#ffffff80'); cv.line(x + 44, y + 44, x + 49, y + 22, 3, '#ffffff80');
}
function header(cv, s, a, detail) {
    const W = screenW(cv), right = W - 26, span = right - 346;
    cv.gradientRect(0, 0, W, 100, [[0, '#0b111c'], [1, '#06080c00']]);
    for (let i = 0; i < 4; i++) cv.fillRect(112 + i * (W - 136) / 4, 98, (W - 136) / 4, 1, ['#0a7cff40', '#ffffff14', '#ffffff14', '#ffffff08'][i]);
    logo(cv, 120, 26);
    cv.text('VDrive', 190, 63, 30, C.text, BOLD);
    if (detail) cv.text('VK Видео', 352, 63, 27, C.dim, TEXT);
    else { cv.card(346, 22, span, 62, 22, [[0, '#141a24'], [1, '#0d1118']]); cv.strokeRoundRect(346, 22, span, 62, 22, 1, C.edge); }
    const tab = (span - 8) / NAV.length;
    if (!detail) NAV.forEach((t, i) => button(cv, s, 'nav:' + t[0], t[1], 350 + i * tab, 25, tab - 4,
        () => a.nav(t[0]), { selected: s.mode === t[0], h: 54, size: 24, nav: true }));
}
function activePlayer(s) { return ['preparing', 'playing', 'paused'].indexOf((s.player || {}).state) >= 0; }
function videoAllowed(s) { return !s.moving || s.allowVideoInMotion === true; }
function carousel(s) { return s.mode === 'home' || s.mode === 'search'; }
function firstTile(s) { return carousel(s) ? Math.max(0, Number(s.offset) || 0) : s.page * 4; }
function fullMetrics(place) {
    const p = place && place.full && place.scale > 0 && place.w > 0 && place.h > 0 ? place : null;
    return {p:p,left:p && p.pageHeight ? p.touchX/p.scale : 110,w:p ? p.w/p.scale : 1600,h:p ? p.h/p.scale : 530,scale:p ? p.scale : 1,
        dx:p ? (p.ox||0)/p.scale : 0,dy:p ? (p.oy||0)/p.scale : 0};
}
function decoderRect(s, place) {
    const m = fullMetrics(place), w = s.fullscreen ? m.w : 830, h = s.fullscreen ? m.h : 325;
    const scale=place && place.scale>0 ? place.scale : 1280/w;
    const shrink=Math.min(1,2048/(w*scale),2048/(h*scale));
    const even=n=>Math.max(64,Math.min(2048,Math.round(n/2)*2));
    return even(w*scale*shrink)+'x'+even(h*scale*shrink);
}
function seekBar(s, place) {
    if (s.fullscreen) {
        const m=fullMetrics(place);
        const left=m.p && m.p.pageHeight ? m.left+16 : 120;
        const right=m.p && m.p.pageHeight ? 16 : 120;
        return {x:left,y:m.h-88,w:m.w-left-right,h:44,scale:m.scale,ox:0,oy:0,dx:m.dx,dy:m.dy};
    }
    return {x:140,y:373,w:790,h:44,scale:place && place.scale || 1,ox:place && place.ox || 0,oy:place && place.oy || 0,dx:0,dy:0};
}
function shownTime(s) { return typeof s.scrubMs === 'number' ? s.scrubMs : s.elapsed; }
function playerTitle(s,fallback){
    const p=s.player||{},item=s.currentItem||{},id=p.id||item.id;
    const candidates=[p.title,item.id===id?item.title:null];
    return candidates.find(title=>typeof title==='string' && title.trim() && title!==id) || fallback;
}
function canSeek(s) {
    return !s.player.live && (['playing','paused'].includes(s.player.state) ||
        s.player.state==='preparing' && s.player.seeking===true);
}
// Scrubbing is handled by onTouch; the timeline is not an iDrive focus target.
function progress(cv, s, b) {
    const ratio=s.total>0 ? Math.max(0,Math.min(1,shownTime(s)/s.total)) : 0;
    const y=b.y+17;
    cv.roundRect(b.x,y+1,b.w,7,3.5,'#ffffff26');
    if (ratio>0) cv.roundRect(b.x,y+1,Math.max(7,b.w*ratio),7,3.5,C.blue);
    cv.circle(b.x+b.w*ratio,y+4.5,13,C.glow);cv.circle(b.x+b.w*ratio,y+4.5,8,'#ffffff');
}
function playerLabel(s) {
    if (s.player.state === 'error') return 'Не удалось открыть видео';
    if (s.player.buffering) return 'Буферизация…';
    return { preparing: 'Готовим видео · ' + Math.max(0, Math.min(100, Number(s.player.pct) || 0)) + '%',
        playing: videoAllowed(s) ? 'Воспроизводится' : 'Аудиорежим', paused: 'На паузе', ended: 'Просмотр завершён', idle: 'Выберите видео' }[s.player.state] || 'VK Видео';
}
// Vector glyphs use the same primitives on the GPU and software renderers.
function glyph(cv, name, x, y, size, color) {
    const k=size/40, line=(a,b,c,d)=>cv.line(x+a*k,y+b*k,x+c*k,y+d*k,3*k,color);
    if (name==='play') cv.quad([[x-9*k,y-14*k],[x-9*k,y+14*k],[x+14*k,y],[x-9*k,y-14*k]],color);
    else if (name==='pause') {cv.roundRect(x-12*k,y-14*k,8*k,28*k,2*k,color);cv.roundRect(x+4*k,y-14*k,8*k,28*k,2*k,color);}
    else if (name==='previous' || name==='next') {
        const d=name==='next' ? 1 : -1;
        cv.quad([[x-13*k*d,y-13*k],[x-13*k*d,y+13*k],[x+7*k*d,y],[x-13*k*d,y-13*k]],color);
        line(12*d,-13,12*d,13);
    }
    else if (name==='close') {line(-10,-10,10,10);line(-10,10,10,-10);}
    else if (name==='back') {line(5,-12,-7,0);line(-7,0,5,12);}
    else if (name==='rw' || name==='ff' || name==='restart') {
        const flip=name==='ff' ? -1 : 1;
        cv.arc(x,y,14*k,17*k,-65,235,color);
        cv.quad([[x-16*k*flip,y-8*k],[x-17*k*flip,y-19*k],[x-7*k*flip,y-15*k],[x-16*k*flip,y-8*k]],color);
        cv.text(name==='restart' ? '0' : '10',x,y+5*k,15*k,color,{literal:true,align:'center',font:'bold'});
    } else if (name==='fullscreen' || name==='collapse' || name==='zoom') {
        const n=name==='collapse' ? 6 : 15, m=name==='collapse' ? 15 : 6;
        [-1,1].forEach(a=>[-1,1].forEach(b=>{line(a*n,b*m,a*n,b*n);line(a*n,b*n,a*m,b*n);}));
        if(name==='zoom') {line(-6,0,6,0);line(0,-6,0,6);}
    } else if (name==='info') {cv.arc(x,y,16*k,18*k,0,360,color);cv.circle(x,y-8*k,2*k,color);line(0,-1,0,10);}
    else if (name==='channel') {cv.roundRect(x-16*k,y-12*k,32*k,23*k,4*k,color);cv.quad([[x-4*k,y-7*k],[x-4*k,y+6*k],[x+6*k,y],[x-4*k,y-7*k]],C.bg);line(-9,17,9,17);}
    else if (name==='favorite') {
        const pts=[];for(let i=0;i<10;i++){const t=(i*36-90)*Math.PI/180,r=(i%2 ? 7 : 17)*k;pts.push([x+Math.cos(t)*r,y+Math.sin(t)*r]);}
        pts.forEach((p,i)=>cv.line(p[0],p[1],pts[(i+1)%10][0],pts[(i+1)%10][1],2.5*k,color));
    }
}
function icon(cv,s,key,name,x,y,size,run,o) {
    o=o||{};const focused=s.focus===key&&!o.disabled;let color=o.disabled ? C.muted : o.danger ? '#ffffff' : o.selected ? C.sky : C.text;
    const cx=x+size/2,cy=y+size/2,big=name==='play'||name==='pause';
    if(focused) cv.circle(cx,cy,size/2+6,C.glow);
    cv.circle(cx,cy,size/2,focused ? '#0a7cfff0' : o.danger ? '#c0353bd8' : big&&!o.disabled ? '#ffffffeb' : '#0a0e15c4');
    cv.arc(cx,cy,size/2-1.2,size/2,0,360,focused ? '#cfe6ff' : '#ffffff26');
    if(big&&!o.disabled&&!focused) color='#06080c';
    glyph(cv,name,x+size/2,y+size/2,size*.53,color);
    if(!o.disabled) target(cv,x-(o.dx||0),y-(o.dy||0),size,size,run,key,size/2);
}
function overlay(cv,s,a,full) {
    const m=fullMetrics(cv.own && cv.xf ? cv.place : null),x=full ? m.left : 120,y=full ? 0 : 113,w=full ? m.w-m.left : 830,h=full ? m.h : 325;
    const dx=full ? m.dx : 0,dy=full ? m.dy : 0;
    const active=s.connected && activePlayer(s), prev=active && s.player.canPrevious===true, next=active && s.player.canNext===true;
    const keys=(full ? ['comments'] : ['back']).concat('fullscreen',prev ? ['previous'] : [],'rw','toggle','ff',next ? ['next'] : [],'zoom','stop');
    if(s.controlsVisible===false) {
        if(cv.own && cv.target) keys.forEach(key=>{
            target(cv,x-dx,y-dy,w,h,a.wakeControls,'player:'+key,0,a.wakeControls);
        });
        return;
    }
    const shadeX=full ? 0 : x,shadeW=full ? m.w : w;
    cv.gradientRect(shadeX,y,shadeW,full ? 90 : 76,[[0,'#05070bd8'],[1,'#05070b00']]);
    cv.gradientRect(shadeX,y+h-100,shadeW,100,[[0,'#05070b00'],[1,'#05070bf0']]);
    if(full) cv.text(fit(cv,playerTitle(s,'Загрузка видео…'),23,m.w-500,TEXT),m.w/2,y+43,23,C.text,{literal:true,align:'center'});
    const bar=seekBar(s,cv.place);progress(cv,s,bar);
    const live=['playing','paused'].indexOf(s.player.state)>=0, canPlay=['playing','paused','ended','error','idle'].indexOf(s.player.state)>=0;
    const center=full ? m.w/2 : x+w/2,cy=y+(full ? h*.48 : h*.43),big=full ? 96 : 80,small=full ? 74 : 60,gap=full ? 64 : 40;
    const opts={dx:dx,dy:dy};
    if(!full) icon(cv,s,'player:back','back',x+20,y+18,48,a.back,opts);
    icon(cv,s,'player:fullscreen',full ? 'collapse' : 'fullscreen',x+w-68,y+18,48,a.fullscreen,
        Object.assign({},opts,{disabled:!videoAllowed(s)||!live}));
    icon(cv,s,'player:previous','previous',center-big/2-gap*2-small*2,cy-small/2,small,()=>a.skip('previous'),Object.assign({},opts,{disabled:!prev}));
    icon(cv,s,'player:rw','rw',center-big/2-gap-small,cy-small/2,small,()=>a.seek(-10000),Object.assign({},opts,{disabled:!canSeek(s)}));
    icon(cv,s,'player:toggle',s.player.state==='playing' ? 'pause' : 'play',center-big/2,cy-big/2,big,a.toggle,Object.assign({},opts,{disabled:!canPlay}));
    icon(cv,s,'player:ff','ff',center+big/2+gap,cy-small/2,small,()=>a.seek(10000),Object.assign({},opts,{disabled:!canSeek(s)}));
    icon(cv,s,'player:next','next',center+big/2+gap*2+small,cy-small/2,small,()=>a.skip('next'),Object.assign({},opts,{disabled:!next}));
    icon(cv,s,'player:zoom','zoom',x+w-148,y+18,48,a.zoom,Object.assign({},opts,{selected:s.videoFill}));
    icon(cv,s,'player:stop','close',x+w-228,y+18,48,a.stop,Object.assign({},opts,{danger:true}));
    if(full)button(cv,s,'player:comments','Комментарии',m.w-264,m.h-172,216,a.openComments,{h:52,size:23,targetDX:dx,targetDY:dy});
    const ty=y+h-(full ? 20 : 10);
    cv.text(clock(shownTime(s)),bar.x,ty,20,C.text,TEXT);
    if(s.videoVisible && live && Number.isInteger(s.player.sourceHeight) && s.player.sourceHeight>0 && s.player.sourceHeight<=8192)
        cv.text(s.player.sourceHeight+'p',bar.x+bar.w/2,ty,20,C.text,{literal:true,align:'center'});
    cv.text(s.total ? clock(s.total) : '—',bar.x+bar.w,ty,20,C.text,{literal:true,align:'right'});
}
function mini(cv, s, a, x, y, w) {
    button(cv, s, 'mini:open', '', x, y, w, a.openPlayer, { h: 46 });
    cv.circle(x + 28, y + 23, 15, C.blue);
    glyph(cv, s.player.state === 'paused' ? 'play' : 'pause', x + 28, y + 23, 15, '#ffffff');
    const title = playerTitle(s,'Текущее видео');
    cv.text(fit(cv, title, 22, w - 205), x + 58, y + 31, 22, C.text, TEXT);
    cv.text(clock(s.elapsed) + '  ›', x + w - 16, y + 31, 22, C.dim, { literal: true, align: 'right' });
}
function footer(cv, s, a) {
    const foot = s.pageHeight-56, home = s.mode === 'home', left = home ? 416 : 120, right = 1570;
    const count = s.items.length, pages = Math.max(1, Math.ceil(count / 4));
    let x = left, end = right;
    if (!carousel(s)) {
        button(cv, s, 'page:prev', '‹ Назад', 120, foot, 190, () => a.page(-1), { h: 46, disabled: !s.page || s.loading });
        button(cv, s, 'page:next', s.loading && count ? 'Загружаем…' : 'Дальше ›', 1380, foot, 190,
            () => a.page(1), { h: 46, disabled: s.loading || s.page + 1 >= pages && !s.next });
        x = 330; end = 1360;
    }
    const visible = s.items.slice(firstTile(s), firstTile(s) + 4);
    const selected = visible.filter(item => item.id === s.selectedId || s.focus === 'video:' + item.id)[0] || visible[0];
    if (selected) { button(cv, s, 'feed:details', 'О видео', x, foot, 194, () => a.details(selected), { h: 46, size: 22 }); x += 214; }
    if (activePlayer(s)) mini(cv, s, a, x, foot, end - x);
    else {
        const index = s.items.findIndex(item => item.id === s.selectedId);
        const label = count ? (carousel(s) ? 'Видео ' + (Math.max(firstTile(s), index) + 1) + ' / ' + count : 'Страница ' + (s.page + 1) + ' / ' + pages) + (s.next ? '+' : '') :
            s.mode === 'library' ? (['history', 'favorites'].indexOf(s.libraryWhich) >= 0 ? 'На этом автомобиле' : 'Из вашего аккаунта VK') : 'VK Видео';
        cv.text(label, (x + end) / 2, foot + 31, 22, C.dim, { literal: true, align: 'center' });
    }
}
// «Обновить» lives next to the section title.
function refresh(cv, s, a, x, w) {
    if (!s.connected) return; // the header shows «Подключаемся…» here instead
    button(cv, s, 'feed:refresh', s.loading ? 'Загружаем…' : s.error && s.items.length ? 'Повторить' : 'Обновить', x, 111, w || 194, a.retry,
        { h: 46, size: 22, disabled: s.loading || s.mode === 'search' && !s.query });
}
function empty(cv, s, a, left) {
    const origin = left || 120, content = origin + 36, width = 1568 - origin;
    if (s.loading) {
        for (let i = 0; i < 4; i++) {
            const x = origin + i * width / 4, w = width / 4 - 16;
            cv.card(x, 180, w, 184, 22, G.card);
            cv.roundRect(x, 385, w - 36, 16, 6, C.raised); cv.roundRect(x, 419, w - 92, 13, 5, C.panel);
        }
        cv.text('Загружаем видео…', origin + width / 2, 295, 30, C.dim, { literal: true, align: 'center' }); return;
    }
    const privateFeed = PRIVATE.indexOf(s.feedWhich || s.mode) >= 0;
    let title, body;
    if (s.error) { title = privateFeed && !s.account.connected ? 'Нужен вход в VK' : 'Не удалось загрузить видео'; body = s.error; }
    else if (s.mode === 'search') {
        title = s.query ? 'Ничего не найдено' : 'Что посмотрим?';
        body = s.query ? 'Попробуйте другой запрос или отправьте ссылку на видео с телефона.' :
            'Введите название видео или канала. На телефоне можно найти видео и передать ссылку в автомобиль.';
    } else if (s.feedWhich === 'favorites') { title = 'Сохраните любимое'; body = 'Нажмите «В избранное» в плеере. Сохранённые на автомобиле видео появятся здесь.'; }
    else if (s.feedWhich === 'history') { title = 'Ваша история появится здесь'; body = 'Откройте видео — мы запомним, где вы остановились, и поможем продолжить просмотр.'; }
    else { title = 'Здесь пока нет видео'; body = s.mode === 'subscriptions' ? 'Видео ваших подписок появятся здесь. Можно обновить ленту или найти канал через поиск.' : 'Обновите список или найдите видео через поиск.'; }
    cv.text(title, content, 224, 36, C.text, BOLD);
    const lines = wrap(cv, body, 27, width - 96, TEXT), pages = Math.max(1, Math.ceil(lines.length / 3));
    const page = Math.min(s.messagePage || 0, pages - 1);
    lines.slice(page * 3, page * 3 + 3).forEach((line, i) => cv.text(line, content, 273 + i * 35, 27, C.dim, TEXT));
    let x = content;
    if (s.error) { button(cv, s, 'feed:retry', 'Повторить', x, 376, 240, a.retry, { primary: true }); x += 260; }
    if (privateFeed && !s.account.connected) button(cv, s, 'feed:signin', 'Войти в VK', x, 376, 240, a.authStart, { primary: !s.error });
    else if (s.mode === 'search') {
        button(cv, s, 'empty:search', 'Ввести запрос', x, 376, 280, a.search, { primary: !s.error });
        button(cv, s, 'empty:phone', 'С телефона', x + 300, 376, 260, a.phone);
    } else if (s.error) button(cv, s, 'feed:network', 'Настройки сети', x, 376, 300, () => a.nav('settings'));
    else button(cv, s, 'empty:search', 'Найти видео', x, 376, 280, () => a.nav('search'), { primary: true });
    if (pages > 1) {
        button(cv, s, 'message:prev', '‹', 1190, 376, 90, () => a.messagePage(-1), { disabled: page === 0 });
        cv.text((page + 1) + '/' + pages, 1334, 410, 22, C.dim, { literal: true, align: 'center' });
        button(cv, s, 'message:next', '›', 1390, 376, 90, () => a.messagePage(1), { disabled: page === pages - 1 });
    }
}
function catalogue(cv, s, a) {
    const home = s.mode === 'home', left = home ? 416 : 120;
    const cardHeight=s.pageHeight-238;
    if (home) {
        const current = s.feedWhich === 'music_mix' ? 'music' : s.feedWhich || 'home', name = id => CATEGORIES.find(row => row[0] === id)[1];
        const extra = MORE_CATEGORIES.indexOf(current) >= 0;
        const rows = s.catsMore ? [['back', '‹ Главные', a.catsMore]].concat(MORE_CATEGORIES.map(id => [id, name(id)]))
            : MAIN_CATEGORIES.map(id => [id, name(id)]).concat([['more', extra ? 'Ещё · ' + name(current) : 'Ещё ›', a.catsMore]]);
        const step = (s.pageHeight - 120) / 6;
        rows.forEach((row, index) => {
            const selected = current === row[0] || row[0] === 'more' && extra;
            button(cv, s, 'category:' + row[0], row[1], 120, 112 + index * step, 270,
                row[2] || (() => a.category(row[0])), {selected: selected, h: step - 8, size: 22});
            if (selected) cv.roundRect(122, 112 + index * step + (step - 8) / 2 - 12, 4, 24, 2, C.blue);
        });
        const active = CATEGORIES.find(row => row[0] === (s.feedWhich || 'home'));
        cv.text(s.feedWhich==='music_mix' ? 'Музыкальный микс' : active ? active[1] : 'Для вас', left, 146, 32, C.text, BOLD);
        const music = s.feedWhich==='music' || s.feedWhich==='music_mix';
        if (music)
            button(cv,s,'music:mix',s.feedWhich==='music_mix' ? 'Новый микс' : 'Музыкальный микс',1240,110,330,a.musicMix,
                {primary:true,h:46,size:23,disabled:s.feedWhich==='music_mix' && s.loading});
        refresh(cv, s, a, music ? 1030 : 1376);
    } else if (s.mode === 'library') {
        let x = 120;
        const tab = LIBRARY_TABS.find(t => t[2].indexOf(s.libraryWhich) >= 0) || LIBRARY_TABS[0];
        LIBRARY_TABS.forEach(t => { button(cv, s, 'library:tab:' + t[0], t[1], x, 111, 230, () => a.library(t[2][0]),
            { selected: t === tab, size: 22, h: 46 }); x += 246; });
        x += 14;
        tab[3].forEach((label, i) => { const id = tab[2][i]; button(cv, s, 'library:' + id, label, x, 111, 184, () => a.library(id),
            { selected: s.libraryWhich === id, size: 22, h: 46 }); x += 196; });
        refresh(cv, s, a, 1376);
    } else if (s.mode === 'search') {
        const label = s.query ? 'Поиск: ' + s.query : 'Поиск VK Видео';
        cv.text(fit(cv, label, 30, 810), 120, 146, 30, C.text, BOLD);
        if (s.query) target(cv, 120, 108, 810, 47, () => a.message(label, 'Поиск'), 'search:query');
        button(cv, s, 'search:input', 'Ввести запрос', 976, 111, 304, a.search, { h: 46, primary: true });
        button(cv, s, 'search:phone', 'С телефона', 1298, 111, 272, a.phone, { h: 46 });
    } else if (s.mode === 'channel') {
        button(cv, s, 'channel:back', '‹ Назад', 120, 111, 188, a.back, { h: 46 });
        cv.text(fit(cv, s.channelTitle || 'Канал VK', 30, 1020), 334, 146, 30, C.text, BOLD);
        refresh(cv, s, a, 1376);
    } else {
        cv.text(s.mode === 'subscriptions' ? 'Ваши подписки' : 'Рекомендации', 120, 146, 32, C.text, BOLD);
        if (s.mode === 'subscriptions' && !s.account.connected) button(cv, s, 'subscriptions:signin', 'Войти в VK', 1076, 111, 280, a.authStart, { h: 46 });
        refresh(cv, s, a, 1376);
    }
    const strip = carousel(s), start = firstTile(s);
    if (strip && cv.clip) cv.clip(left - 8, 168, 1586 - left, cardHeight + 6);
    if (!s.items.length) empty(cv, s, a, left);
    // Four equal tiles; the selected one is marked with a frame and glow, never by width.
    const shown = s.items.slice(start, start + 4);
    const narrow = (1570 - left - 48) / 4;
    const slotW = () => narrow;
    const slotX = i => left + i * (narrow + 16);
    if (s.items.length) (strip ? s.items : shown).forEach((item, index) => {
        const i = strip ? index - start : index, key = 'video:' + item.id;
        if (strip && (i < 0 || i > 3)) {
            target(cv, i < 0 ? -358 : 1604, 172, 354, 290, () => a.play(item), key, 22);
            return;
        }
        const x = slotX(i), W = narrow, y = 172, H = cardHeight;
        const thumb = s.thumbs[item.id], position = (s.positions || {})[item.id], focused = s.focus === key;
        const picked = focused || item.id === s.selectedId;
        const tw = W - 16, th = Math.round(tw * 9 / 16), tx = x + 8, ty = y + 8;
        cv.card(x, y, W, H, 22, picked ? G.cardHi : G.card);
        cv.strokeRoundRect(x, y, W, H, 22, picked ? 2 : 1, picked ? '#5fb2ffaa' : C.edge);
        if (picked) cv.gradientRect(x + 20, y, W - 40, 2, [[0, C.blue], [1, C.blue]]);
        if (focused) focusRing(cv, x, y, W, H, 22);
        if (thumb && cv.own && cv.place && cv.picture) cv.picture(thumb.pid, tx, ty, tw, th, 14);
        else {
            cv.card(tx, ty, tw, th, 14, [[0, '#1f2b3d'], [1, '#0c1119']]);
            cv.circle(tx + tw / 2, ty + th / 2, 34, picked ? '#0a7cff40' : '#ffffff10');
            cv.circle(tx + tw / 2, ty + th / 2, 25, picked ? C.blue : '#ffffffe6');
            glyph(cv, item.playable === false ? 'info' : 'play', tx + tw / 2 + 2, ty + th / 2, 25, picked ? '#ffffff' : C.bg);
        }
        if (item.is_live || Number(item.duration_s) > 0) {
            const duration = item.upcoming ? 'Скоро' : item.is_live ? 'В эфире' : (item.was_live ? 'Запись · ' : '') + clock(item.duration_s * 1000), dw = cv.textWidth(duration, 20, TEXT) + 22;
            cv.roundRect(tx + tw - dw - 8, ty + th - 38, dw, 30, 14, '#05070bd8');
            cv.text(duration, tx + tw - 8 - dw / 2, ty + th - 16, 20, C.text, { literal: true, align: 'center' });
        }
        if (position && position.total > 0) {
            const ratio = Math.min(1, Math.max(0, position.ms / position.total));
            cv.roundRect(tx + 10, ty + th - 6, tw - 20, 4, 2, '#ffffff40'); cv.roundRect(tx + 10, ty + th - 6, Math.max(4, (tw - 20) * ratio), 4, 2, C.blue);
        }
        const channel = item.channel || (Array.isArray(item.meta) ? item.meta.join(' · ') : item.meta || 'VK Видео');
        block(cv, item.title || 'VK Видео', tx + 4, ty + th + 32, 22, tw - 8, C.text, Math.max(1, Math.min(2, Math.floor((H - th - 54) / 27))), BOLD, 27);
        const when = published(item.published, s.now), ww = when ? cv.textWidth(when, 20, TEXT) + 16 : 0;
        cv.text(fit(cv, channel, 20, tw - 8 - ww, TEXT), tx + 4, y + H - 16, 20, C.dim, TEXT);
        if (when) cv.text(when, tx + tw - 4, y + H - 16, 20, C.dim, { literal: true, align: 'right' });
        target(cv, x, y, W, H, () => a.play(item), key, 22);
    });
    if (strip && s.items.length && s.next) {
        const i = s.items.length - start, x = i < 4 ? slotX(i) + 4 : 1608;
        if (i >= 0 && i < 4) {
            cv.card(x - 4, 172, narrow, cardHeight, 22, s.focus === 'feed:more' ? G.cardHi : G.card);
            cv.strokeRoundRect(x - 4, 172, narrow, cardHeight, 22, 1, C.edge);
            if (s.focus === 'feed:more') focusRing(cv, x - 4, 172, narrow, cardHeight, 22);
            block(cv, s.error ? 'Повторить загрузку' : s.loading ? 'Загружаем видео…' : 'Ещё видео', x + 24, 281, 28, narrow - 50, C.text, 3, BOLD);
        }
        target(cv, i < 4 ? x - 4 : 1604, 172, narrow, cardHeight, a.more, 'feed:more', 22, a.moveTiles);
    }
    if (strip && cv.noclip) cv.noclip();
    if (s.error && s.items.length) {
        cv.card(Math.max(left,330), 356, 1020, 94, 22, [[0, '#3a2a17f5'], [1, '#2a1f12f5']]); cv.strokeRoundRect(Math.max(left,330), 356, 1020, 94, 22, 1, '#ffc56b40');
        block(cv, s.error, Math.max(left,330) + 22, 388, 23, 975, C.amber, 2);
        target(cv, Math.max(left,330), 356, 1020, 94, () => a.message(s.error, 'Не удалось загрузить следующую страницу'), 'feed:error');
    }
    footer(cv, s, a);
}
function player(cv, s, a) {
    const x = 120, y = 113, w = 830, h = 325, visible = s.videoVisible && videoAllowed(s);
    cv.card(x, y, w, h, 22, [[0, '#0e131b'], [1, '#05070a']]); cv.strokeRoundRect(x, y, w, h, 22, 1, C.edge);
    if (visible && cv.own && cv.video) cv.video(1, x, y, w, h, 18);
    else {
        cv.text(!videoAllowed(s) ? 'Аудиорежим' : playerLabel(s), x + w / 2, y + 87, 30, C.text, { literal: true, align: 'center', font: 'bold' });
        cv.text(!videoAllowed(s) ? 'Видео доступно на стоянке' : s.player.state === 'error' ? 'Откройте подробности или повторите' : 'VK Видео', x + w / 2, y + 251, 25, C.dim, { literal: true, align: 'center' });
    }
    if (visible && s.player.buffering) {
        cv.roundRect(x + 18, y + 18, 268, 46, 14, '#0a0e15e0');
        cv.text('Буферизация…', x + 152, y + 49, 24, C.text, { literal: true, align: 'center' });
    }
    if(s.comments){
        require('./comments_view').draw(cv,s,a.comments,{button,block,fit,published,wrap},972,113,606,Math.min(402,Math.max(320,s.pageHeight-118)));
        overlay(cv,s,a,false);return;
    }
    const item = s.currentItem || {}, ix = 980;
    // Title up to two lines, channel and status straight below it.
    const titleLines = Math.min(2, block(cv, playerTitle(s,'Загрузка видео…'), ix, 145, 28, 590, C.text, 2, BOLD, 34).length);
    target(cv, ix, 112, 590, 40 + titleLines * 34, () => a.details(), 'player:title');
    const cy = 145 + titleLines * 34 + 8;
    cv.text(fit(cv, item.channel || 'VK Видео', 24, 590, TEXT), ix, cy, 24, C.dim, TEXT);
    cv.circle(ix + 7, cy + 30, 6, s.player.buffering ? C.amber : s.player.state === 'playing' ? C.green : C.sky);
    cv.text(playerLabel(s), ix + 24, cy + 38, 24, s.player.buffering ? C.amber : C.text, TEXT);
    if (s.playError) {
        block(cv, s.playError, ix, cy + 70, 22, 590, C.amber, 2, TEXT, 25);
        target(cv, ix, cy + 48, 590, 55, () => a.errorDetails(), 'player:error');
    }
    const extras = [
        ['details','info','О видео',()=>a.details(),false],
        ['restart','restart','С начала',a.restart,['playing','paused'].indexOf(s.player.state)<0],
        ['favorite','favorite','Избранное',a.favorite,false],
        ['channel','channel','Канал',()=>a.channel(),!Number(item.owner_id)]
    ];
    extras.forEach((row,i)=>{
        const bx=ix+(i%2)*300,by=s.playError ? 330+Math.floor(i/2)*64 : 300+Math.floor(i/2)*72,bw=290,bh=60,key='player:'+row[0],dis=row[4];
        const focused=s.focus===key&&!dis,sel=row[0]==='favorite'&&(s.favorites||{})[s.player.id];
        cv.card(bx,by,bw,bh,14,dis ? G.off : sel ? G.cardHi : G.raised);
        cv.strokeRoundRect(bx,by,bw,bh,14,1,sel ? '#5fb2ff66' : dis ? '#ffffff1c' : C.edge);
        if(focused) focusRing(cv,bx,by,bw,bh,14);
        cv.circle(bx+30,by+30,20,dis ? '#ffffff14' : focused||sel ? C.blue : '#ffffff14');
        glyph(cv,row[1],bx+30,by+30,22,dis ? C.dim : C.text);
        cv.text(row[2],bx+62,by+38,22,dis ? C.dim : C.text,focused ? BOLD : TEXT);
        if(dis) cv.text('нет',bx+bw-18,by+38,20,C.dim,{literal:true,align:'right'});
        if(!dis) target(cv,bx,by,bw,bh,row[3],key,14);
    });
    button(cv,s,'player:comments','Комментарии',ix,462,590,a.openComments,{h:52,size:23,disabled:!s.player.id});
    overlay(cv,s,a,false);
}
function fullscreenPlayer(cv, s, a) {
    const metrics=fullMetrics(cv.own && cv.xf ? cv.place : null),p=metrics.p,w=metrics.w,h=metrics.h;
    if(p) {cv.chrome=null;cv.xf(p.scale,0,0);}
    cv.fillRect(0,0,w,h,'#000000');
    if(s.videoVisible && cv.own && cv.video) cv.video(1,0,0,w,h,0);
    else cv.text(playerLabel(s),(w+metrics.left)/2,h*.25,30,C.text,{literal:true,align:'center',font:'bold'});
    overlay(cv,s,a,true);
    if(s.controlsVisible!==false && s.player.buffering) cv.text('Буферизация…',(w+metrics.left)/2,h/2+92,24,C.amber,{literal:true,align:'center'});
    if(p) cv.xf();
}

function officialUrl(url) { return typeof url === 'string' && /^https:\/\/(?:qr\.vk\.ru|id\.vk\.(?:ru|com))\/[^\s\\]*$/i.test(url); }
function qrPanel(cv, url, label) {
    cv.card(120, 172, 326, 278, 22, G.card); cv.strokeRoundRect(120, 172, 326, 278, 22, 1, C.edge);
    if (!url) {
        cv.circle(283, 278, 62, '#0a7cff1f');
        cv.card(240, 240, 86, 76, 22, G.primary);
        cv.quad([[272, 258], [272, 298], [304, 278], [272, 258]], '#ffffff');
        cv.text(label || 'VK Видео', 283, 370, 23, C.dim, { literal: true, align: 'center' }); return true;
    }
    try {
        const matrix = encodeQR(url), mod = Math.floor(260 / (matrix.length + 8)), side = (matrix.length + 8) * mod;
        if (mod < 2) throw new Error('QR too dense');
        const left = 283 - side / 2, top = 311 - side / 2;
        cv.roundRect(left - 6, top - 6, side + 12, side + 12, 12, '#ffffff');
        matrix.forEach((row, r) => {
            for (let col = 0; col < row.length;) {
                if (!row[col]) { col++; continue; }
                let end = col + 1; while (end < row.length && row[end]) end++;
                cv.fillRect(left + (col + 4) * mod, top + (r + 4) * mod, (end - col) * mod, mod, '#000000'); col = end;
            }
        });
        return true;
    } catch (error) {
        block(cv, 'QR-код не поместился. Обновите его и повторите.', 144, 260, 25, 278, C.amber, 4); return false;
    }
}
function profile(cv, s, a) {
    const auth = s.auth || { state: 'unknown' }, account = s.account || {};
    cv.text('Ваш VK Видео', 120, 145, 34, C.text, BOLD);
    if (auth.state === 'signed_in' || account.connected && auth.state !== 'signed_out') {
        qrPanel(cv, null, 'Аккаунт подключён');
        block(cv, auth.name || account.name || 'Вы вошли в VK', 490, 217, 36, 1040, C.text, 2, BOLD, 44);
        const info = auth.error || 'Подписки, история и сохранённые видео доступны в вашем аккаунте.';
        block(cv, info, 490, 324, 28, 1000, auth.error ? C.amber : C.dim, 2);
        if (auth.error) target(cv, 490, 294, 1040, 83, () => a.message(info, 'Профиль VK'), 'profile:error');
        button(cv, s, 'profile:subscriptions', 'Мои подписки', 490, 397, 326, () => a.nav('subscriptions'), { primary: true });
        button(cv, s, 'profile:library', 'Смотреть позже', 836, 397, 326, () => a.library('watch_later'));
        button(cv, s, 'auth:logout', s.authBusy ? 'Выходим…' : 'Выйти из VK', 1182, 397, 388, a.logout, { disabled: s.authBusy });
        if (activePlayer(s)) mini(cv, s, a, 490, 474, 1080);
        return;
    }
    const waiting = ['waiting', 'code_required'].indexOf(auth.state) >= 0, starting = auth.state === 'starting';
    const valid = waiting && officialUrl(auth.url);
    qrPanel(cv, valid ? auth.url : null, starting ? 'Получаем QR-код…' : auth.state === 'expired' ? 'QR-код истёк' : 'Официальный вход VK');
    let title = 'Подключите аккаунт VK', body = 'Войдите, чтобы смотреть свои подписки, историю и сохранённые видео. Общий каталог и поиск доступны без входа.';
    if (starting) { title = 'Запрашиваем вход у VK…'; body = 'Дождитесь QR-кода, затем подтвердите вход в приложении VK на телефоне.'; }
    else if (waiting) {
        title = auth.state === 'code_required' ? 'VK просит код подтверждения' : 'Подтвердите вход на телефоне';
        body = valid ? (auth.state === 'code_required' ? 'Введите одноразовый код от VK штатной клавиатурой автомобиля на стоянке.' :
            'Отсканируйте официальный QR-код VK камерой телефона. После подтверждения аккаунт появится здесь.') : 'VK не прислал корректный QR-код. Обновите вход и повторите.';
    } else if (auth.state === 'expired') { title = 'Время входа истекло'; body = 'Обновите QR-код и подтвердите вход на телефоне заново.'; }
    else if (auth.state === 'cancelled') { title = 'Вход отменён'; body = 'Вы можете продолжить без аккаунта или запросить новый QR-код.'; }
    else if (auth.state === 'error' || auth.error) { title = 'Не удалось войти в VK'; body = auth.error || 'Повторите вход после восстановления связи.'; }
    block(cv, title, 490, 207, 32, 1050, C.text, 2, BOLD, 38);
    const lines = block(cv, body, 490, 289, 27, 1040, C.dim, 3, TEXT, 34);
    if (lines.length > 3) button(cv, s, 'auth:details', 'Полный текст ›', 490, 365, 360, () => a.message(body, title), { h: 42, size: 23 });
    if (auth.error && waiting) {
        cv.text(fit(cv, auth.error, 23, 1040, TEXT), 490, 391, 23, C.amber, TEXT);
        target(cv, 490, 365, 1040, 35, () => a.message(auth.error, 'Ответ VK'), 'auth:error');
    } else if (waiting && s.authRemaining) cv.text('Официальный вход VK · осталось ' + clock(s.authRemaining * 1000), 490, 391, 24, C.sky, TEXT);
    else if (lines.length <= 3) cv.text('Вход с телефона подтверждается только в VK', 490, 391, 23, C.dim, TEXT);
    if (waiting || starting) {
        button(cv, s, 'auth:cancel', 'Отменить', 490, 414, 264, a.authCancel, { h: 50 });
        button(cv, s, auth.state === 'code_required' ? 'auth:code' : 'auth:refresh', auth.state === 'code_required' ? 'Ввести код' : 'Новый QR-код', 774, 414, 796,
            auth.state === 'code_required' ? a.authCode : a.authStart, { primary: true, disabled: starting, h: 50 });
    } else button(cv, s, 'auth:start', ['expired', 'error'].indexOf(auth.state) >= 0 ? 'Повторить вход' : 'Войти в VK', 490, 414, 1080, a.authStart, { primary: true, h: 50 });
    if (activePlayer(s)) mini(cv, s, a, 490, 474, 1080);
}
function phone(cv, s, a) {
    cv.text('Видео с телефона', 120, 145, 34, C.text, BOLD);
    const remote = s.remote || {}, expired = s.remoteUntil > 0 && !s.remoteRemaining;
    const url = !expired && !remote.error && typeof remote.url === 'string' && /^https?:\/\/[^\s]+$/i.test(remote.url) ? remote.url : '';
    qrPanel(cv, url, expired ? 'QR-код истёк' : 'Подключаем телефон…');
    cv.text('Откройте страницу по QR-коду', 490, 217, 33, C.text, BOLD);
    const body = remote.error || (expired ? 'Сессия завершена. Обновите QR-код и откройте страницу заново.' :
        url ? 'Передайте ссылку VK Видео или введите поисковый запрос. Результат появится в автомобиле.' : 'Подключите телефон к Wi-Fi автомобиля и дождитесь QR-кода.');
    const lines = block(cv, body, 490, 276, 28, 1040, remote.error ? C.amber : C.dim, 3, TEXT, 36);
    if (lines.length > 3) target(cv, 490, 249, 1040, 114, () => a.message(body, 'Видео с телефона'), 'phone:error');
    cv.text('Эта страница передаёт видео · вход в VK находится в профиле', 490, 389, 24, C.dim, TEXT);
    if (url && s.remoteRemaining) cv.text('Сессия: ' + clock(s.remoteRemaining * 1000), 283, 482, 22, C.dim, { literal: true, align: 'center' });
    button(cv, s, 'phone:back', '‹ Назад', 490, 414, 244, a.back, { h: 50 });
    button(cv, s, 'phone:refresh', 'Обновить QR', 754, 414, 360, a.phone, { primary: true, h: 50 });
    button(cv, s, 'phone:profile', 'Профиль VK', 1134, 414, 436, () => a.nav('profile'), { h: 50 });
    if (activePlayer(s)) mini(cv, s, a, 490, 474, 1080);
}
function settings(cv, s, a) {
    const cache = s.cache || {};
    cv.text('Настройки', 120, 145, 34, C.text, BOLD);
    if (s.motionAsk) return motionDialog(cv, s, a);
    [[120, 456], [606, 456], [1092, 478]].forEach(p => { cv.card(p[0], 175, p[1], 224, 22, G.card); cv.strokeRoundRect(p[0], 175, p[1], 224, 22, 1, C.edge); });
    cv.text('Качество видео', 144, 214, 29, C.text, BOLD);
    block(cv, s.quality==='auto'?'По скорости интернета':'Для следующего видео', 144, 250, 23, 408, C.dim, 1);
    ['auto', '360', '480', '720'].forEach((q, i) => button(cv, s, 'quality:' + q, q==='auto'?'Авто':q+'p', 144 + i * 104, 270, 96, () => a.quality(q), { selected: s.quality === q, h: 52, size:22 }));
    const autoplayOn = s.autoplay === true;
    // Autoplay row fits the card: label left, state and switch right.
    cv.card(144, 334, 408, 52, 14, autoplayOn ? G.cardHi : G.raised);
    cv.strokeRoundRect(144, 334, 408, 52, 14, 1, C.edge);
    if (s.focus === 'autoplay:toggle') focusRing(cv, 144, 334, 408, 52, 14);
    cv.text('Автоплей', 166, 368, 24, C.text, TEXT);
    cv.text(autoplayOn ? 'Вкл' : 'Выкл', 466, 367, 22, autoplayOn ? C.green : C.dim, {literal:true,align:'right'});
    cv.roundRect(480, 348, 48, 24, 12, autoplayOn ? C.green : '#ffffff26');
    cv.circle(autoplayOn ? 516 : 492, 360, 9, '#ffffff');
    target(cv, 144, 334, 408, 52, a.autoplayToggle, 'autoplay:toggle', 14);
    cv.text('Подключение', 630, 214, 29, C.text, BOLD);
    block(cv, 'Маршрут загрузки видео', 630, 250, 23, 408, C.dim, 1);
    button(cv, s, 'network:direct', 'Напрямую', 630, 270, 194, () => a.network('direct'), { selected: s.account.network === 'direct', h: 52, size: 23 });
    button(cv, s, 'network:wireguard', 'WireGuard', 840, 270, 198, () => a.network('wireguard'), { selected: s.account.network === 'wireguard', h: 52, size: 23 });
    cv.text('Не грузится — смените маршрут', 630, 362, 22, C.dim, TEXT);
    cv.text('Кэш видео · авто', 1116, 214, 29, C.text, BOLD);
    const bytes = Number(cache.bytes), free = Number(cache.free);
    cv.text(Number.isFinite(bytes) && bytes >= 0 ? (bytes / 1048576).toFixed(bytes >= 10485760 ? 0 : 1) + ' МБ на устройстве' : 'Временные файлы видео', 1116, 250, 23, C.dim, TEXT);
    button(cv, s, 'cache:clear', cache.busy ? 'Очищаем…' : activePlayer(s) ? 'Остановить и очистить' : 'Очистить кэш', 1116, 270, 430, a.clearCache, { disabled: cache.busy, h: 52, size: 23 });
    const info = cache.error || (Number.isFinite(free) && free >= 0 ? 'Свободно ' + (free / 1073741824).toFixed(1) + ' ГБ · резерв 512 МБ' : 'Размер по свободному месту. Резерв 512 МБ.');
    block(cv, info, 1116, 356, 22, 430, cache.error ? C.amber : C.dim, 2);
    if (cache.error) target(cv, 1116, 332, 430, 62, () => a.message(cache.error, 'Очистка кэша'), 'cache:error');
    const enabled = s.allowVideoInMotion === true, focused = s.focus === 'motion:allow';
    cv.card(120, 412, 1450, 48, 14, enabled ? G.cardHi : G.card);
    cv.strokeRoundRect(120, 412, 1450, 48, 14, 1, C.edge);
    if (focused) focusRing(cv, 120, 412, 1450, 48, 14);
    cv.roundRect(1300, 424, 48, 24, 12, enabled ? C.green : '#ffffff26');
    cv.circle(enabled ? 1336 : 1312, 436, 9, '#ffffff');
    cv.text('Разрешить видео в движении', 144, 444, 25, C.text, TEXT);
    cv.text('Экран виден водителю', 560, 443, 22, C.dim, TEXT);
    cv.text(enabled ? 'Включено' : 'Выключено', 1546, 443, 24, enabled ? C.green : C.dim, {literal:true,align:'right'});
    target(cv, 120, 412, 1450, 48, a.allowMotion, 'motion:allow', 12);
    button(cv,s,'settings:diagnostics','Журнал ошибок',120,474,330,a.diagnostics,{h:46,size:23});
    if (activePlayer(s)) mini(cv, s, a, 470, 474, 1100);
    else cv.text('VDrive' + (s.version ? ' · ' + s.version : ''), 1546, 508, 23, C.dim, {literal:true,align:'right'});
}
function motionDialog(cv, s, a) {
    cv.card(120, 175, 1450, 290, 22, [[0, '#3a2a17'], [1, '#221810']]); cv.strokeRoundRect(120, 175, 1450, 290, 22, 1, '#ffc56b55');
    cv.text('Включить видео в движении?', 156, 232, 32, C.text, BOLD);
    block(cv, 'Экран виден водителю. Смотреть видео за рулём опасно и может быть запрещено правилами. Включайте только если на экран смотрят пассажиры.',
        156, 280, 24, 1370, C.amber, 3, TEXT, 32);
    button(cv, s, 'motion:cancel', 'Отмена', 156, 386, 400, a.motionCancel, { primary: true, h: 56 });
    button(cv, s, 'motion:confirm', 'Включить', 1134, 386, 400, a.motionConfirm, { h: 56 });
}
function detail(cv, s, a) {
    const d = s.detail, lines = wrap(cv, d.text, 28, 1390, TEXT), pages = Math.max(1, Math.ceil(lines.length / 7));
    const page = Math.min(d.page || 0, pages - 1);
    cv.text(d.title || 'Сообщение', 120, 149, 34, C.text, BOLD);
    if(d.diagnosticJournal){
        button(cv,s,'diagnostics:newer','‹ Новее',1030,114,240,()=>a.diagnosticMove(-1),{h:42,size:23,disabled:!d.diagnosticIndex});
        button(cv,s,'diagnostics:older','Ранее ›',1290,114,280,()=>a.diagnosticMove(1),{h:42,size:23,
            disabled:d.diagnosticIndex>=(s.diagnosticReports || []).length-1});
    }
    lines.slice(page * 7, page * 7 + 7).forEach((line, i) => cv.text(line, 144, 202 + i * 35, 28, C.text, TEXT));
    button(cv, s, 'detail:prev', '‹ Назад', 120, 464, 240, () => a.detailPage(-1), { disabled: page === 0, h: 56 });
    cv.text((page + 1) + ' / ' + pages, 800, 500, 24, C.dim, { literal: true, align: 'center' });
    button(cv, s, 'detail:next', 'Далее ›', 1030, 464, 240, () => a.detailPage(1), { disabled: page >= pages - 1, h: 56 });
    button(cv, s, 'detail:close', 'Закрыть', 1290, 464, 280, a.back, { primary: true, h: 56 });
}
function draw(cv, input, a) {
    const s = Object.assign({ items: [], thumbs: {}, account: {}, player: {}, positions: {}, page: 0, quality: '480' }, input);
    s.pageHeight = cv.place && cv.place.pageHeight || cv.h || 520;
    const full = s.mode === 'player' && s.fullscreen && !s.detail && videoAllowed(s) &&
        (activePlayer(s) || (s.player.state === 'ended' && s.autoplay && s.player.endToken));
    cv.fullscreenVideo = full;
    cv.clear(full ? '#000000' : C.bg);
    if (!full) { cv.gradientRect(0, 100, Math.max(1600,(cv.place && (cv.place.w-cv.place.ox)/cv.place.scale)||0), s.pageHeight-100, [[0, '#06080c'], [0.7, '#070a10'], [1, '#0a1220']]); }
    if (!full) header(cv, s, a, !!s.detail);
    if (full) fullscreenPlayer(cv, s, a);
    else if (s.detail) detail(cv, s, a);
    else if (s.mode === 'player') player(cv, s, a);
    else if (s.mode === 'profile' || s.mode === 'account') profile(cv, s, a);
    else if (s.mode === 'settings') settings(cv, s, a);
    else if (s.mode === 'phone') phone(cv, s, a);
    else catalogue(cv, s, a);
    if (!s.connected) {
        if (!full) { cv.circle(1554, 128, 6, C.amber); cv.text('Подключаемся…', 1540, 136, 22, C.amber, {literal:true,align:'right'}); }
    } else if (s.notice && !s.detail) {
        // Notices run as a strip along the bottom so they never cover the tiles.
        const y = s.pageHeight - 62, w = (full ? 1600 : screenW(cv)) - 240;
        cv.card(120, y, w, 56, 14, [[0, '#1d3354f8'], [1, '#13233cf8']]); cv.strokeRoundRect(120, y, w, 56, 14, 1, '#5fb2ff40');
        cv.text(fit(cv, s.notice, 24, w - 48, TEXT), 144, y + 37, 24, C.text, TEXT);
        target(cv, 120, y, w, 56, () => a.message(s.notice), 'notice:details');
    }
    if (s.demo) {
        cv.roundRect(1210, 2, 360, 20, 6, '#513924');
        cv.text('ДЕМО · синтетические данные', 1390, 17, 15, C.amber, { literal: true, align: 'center' });
    }
    require('./volume').draw(cv,s.volume,full);
    return cv;
}

// Keep long official VK URLs intact. The full encoder lives next to the UI and
// retains Project Nayuki's MIT notice. Cache only a few ephemeral matrices.
const qrCache = new Map();
function encodeQR(text) {
    text = String(text);
    if (qrCache.has(text)) return qrCache.get(text);
    const code = QR.QrCode.encodeText(text, QR.QrCode.Ecc.MEDIUM), matrix = [];
    for (let y = 0; y < code.size; y++) {
        const row = [];
        for (let x = 0; x < code.size; x++) row.push(code.getModule(x, y));
        matrix.push(row);
    }
    if (qrCache.size >= 4) qrCache.delete(qrCache.keys().next().value);
    qrCache.set(text, matrix);
    return matrix;
}
module.exports = { published, MAIN_CATEGORIES, MORE_CATEGORIES, LIBRARY_TABS, draw, clock, fit, wrap, NAV, CATEGORIES, LIBRARY, officialUrl, encodeQR, carousel, firstTile, decoderRect, seekBar, canSeek, playerTitle };
