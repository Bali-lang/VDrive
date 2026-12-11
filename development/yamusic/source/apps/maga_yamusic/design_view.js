'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// Design 0.7: BMW iDrive-style (blue accent, glass panels, plain white transport icons).
const QR=require('./qrcodegen'),parseUrl=require('url').parse,G=require('./design_layout'),icon=require('./design_icons').icon;
const C={bg:'#0a0d12',screen:'#10141b',side:'#0a0c11',panel:'#171b23',row:'#232832',text:'#f4f6f9',dim:'#8d95a2',
    yellow:'#2e8bef',accent:'#2e8bef',frame:'#8ec5f5',btn:'#1f6fc6',red:'#2e8bef',danger:'#ef4a3c',
    line:'#ffffff14',rule:'#2b313b',edge:'#414959',ink:'#ffffff',glow:'#2e8bef33',cover:'#5d6c82'};
const NAV=[['home','Главная'],['search','Поиск'],['collection','Коллекция'],['settings','Настройки']];
const GLASS=[[0,'#2b3340'],[0.45,'#1b212b'],[1,'#141920']];
function opts(font,align){const o={literal:true,font:font||'label'};if(align)o.align=align;return o;}
function fit(cv,text,size,width,font){
    text=String(text||'');const o=opts(font);
    if(!(width>0))return '';
    if(cv.textWidth(text,size,o)<=width)return text;
    if(cv.textWidth('…',size,o)>width)return '';
    const chars=Array.from(text);let lo=0,hi=chars.length;
    while(lo<hi){const mid=Math.ceil((lo+hi)/2);if(cv.textWidth(chars.slice(0,mid).join('')+'…',size,o)<=width)lo=mid;else hi=mid-1;}
    return chars.slice(0,lo).join('')+'…';
}
function label(cv,text,x,y,size,color,width,font,align){cv.text(fit(cv,text,size,width===undefined?1400:width,font),x,y,size,color||C.text,opts(font,align));}
function clock(ms){const value=Math.max(0,Math.floor((ms||0)/1000));return Math.floor(value/60)+':'+String(value%60).padStart(2,'0');}
let lastMinute, dateText, timeText;
function drawDateTime(cv,s,l){
    const minute=s.clockMinute===undefined?Math.floor(Date.now()/60000):s.clockMinute;
    if(minute!==lastMinute){
        const date=new Date(minute*60000);
        date.setHours(date.getHours()+3);
        const two=n=>String(n).padStart(2,'0');
        dateText=two(date.getDate())+'.'+two(date.getMonth()+1)+'.'+date.getFullYear();
        timeText=two(date.getHours())+':'+two(date.getMinutes());
        lastMinute=minute;
    }
    const right=l.w-32;
    cv.text(dateText,right-89,26,19,C.dim,opts('label','right'));
    cv.fillRect(right-77,8,2,18,C.accent);
    cv.text(timeText,right,26,26,C.text,opts('label','right'));
}
function officialUrl(url){try{const u=parseUrl(String(url));return u.protocol==='https:'&&!u.auth&&['ya.ru','oauth.yandex.ru','passport.yandex.ru','id.yandex.ru'].indexOf(u.hostname)>=0;}catch(e){return false;}}
function sourceText(source){
    if(!source)return '';
    if(source.codec==='flac')return 'FLAC · Lossless'+(source.bitsPerSample?' · '+source.bitsPerSample+' бит':'')+(source.sampleRate?' · '+String(source.sampleRate/1000).replace('.',',')+' кГц':'');
    const bitrate=source.measuredBitrateKbps||source.bitrateKbps;
    return String(source.codec||'MP3').toUpperCase()+(bitrate?' · '+Math.round(bitrate)+' кбит/с':'');
}
function panel(cv,x,y,w,h,r,border){cv.card(x,y,w,h,r==null?4:r,GLASS);cv.strokeRoundRect(x,y,w,h,r==null?4:r,border||1.5,C.edge);}
function raisedY(cv,s,key,x,y,w,h,r){
    if(s.focus!==key)return y;
    const top=Math.max(0,y-3);
    cv.roundRect(x+2,top+5,w-4,h,r,'#00000085');
    cv.card(x,top,w,h,r,[[0,'#394350'],[1,'#262d38']]);
    return top;
}
function hit(cv,s,key,x,y,w,h,run,turn,hold,radius){
    const l=G.layout(s),minimum=64/l.k;
    let left=Math.max(l.left,x-(Math.max(w,minimum)-w)/2),top=Math.max(0,y-(Math.max(h,minimum)-h)/2);
    const width=Math.min(Math.max(w,minimum),l.w-left),height=Math.min(Math.max(h,minimum),l.h-top);
    if(!(width>0&&height>0))return;
    cv.target(left,top,width,height,run||(()=>{}),key,radius===undefined?14:radius,turn,hold);
}
function backButton(cv,s,key,x,y,a,l){
    const w=150,h=Math.max(56,64/l.k),r=12,base=y,size=22;
    y=raisedY(cv,s,key,x,y,w,h,r);const cy=y+h/2;
    const text='Назад',textW=cv.textWidth(text,size,opts('label')),arrowW=10,gap=12,left=x+(w-arrowW-gap-textW)/2;
    cv.card(x,y,w,h,r,s.focus===key?[[0,'#203c5a'],[1,'#152c43']]:GLASS);
    cv.strokeRoundRect(x,y,w,h,r,1.2,'#3b4c62');
    icon(cv,'back',left+arrowW/2,cy,s.focus===key?C.text:C.dim,14);
    label(cv,text,left+arrowW+gap,cy+7,size,C.text,textW+2,'label');
    hit(cv,s,key,x,base,w,h,a.back,null,null,r);
}
function button(cv,s,key,text,x,y,w,run,on,small,color){
    const h=small?48:56,base=y;
    y=raisedY(cv,s,key,x,y,w,h,4);
    if(key==='wave' && s.mode==='home'){
        cv.card(x,y,w,h,h/2,[[0,'#355579'],[1,'#152c47']]);
        cv.strokeRoundRect(x,y,w,h,h/2,2,s.focus===key?'#98d6fc':'#4d6c90');
    }else if(on && color)cv.roundRect(x,y,w,h,4,color);
    else if(on)cv.card(x,y,w,h,4,[[0,'#2f87e0'],[1,'#1b64b5']]);
    else{cv.card(x,y,w,h,4,[[0,'#2b313c'],[1,'#1b2029']]);cv.strokeRoundRect(x,y,w,h,4,1.5,'#3d4552');}
    if(s.focus===key)cv.roundRect(x,y,w,h,key==='wave'&&s.mode==='home'?h/2:4,'#ffffff20');
    label(cv,text,x+w/2,y+h/2+(small?6:8),small?19:23,on?C.ink:color||C.text,w-32,'label','center');hit(cv,s,key,x,base,w,h,run);
}
function halo(cv,x,y,w,h,r){
    cv.strokeRoundRect(x-6,y-6,w+12,h+12,r+6,7,'#4fc4ff10');
    cv.strokeRoundRect(x-2,y-2,w+4,h+4,r+2,3,'#7bd6fc77');
}
function transportDisc(cv,cx,cy,r,focused){
    cv.circle(cx,cy,r+5,'#2989e42c');
    cv.card(cx-r,cy-r,r*2,r*2,r,[[0,focused?'#5796c4':'#355779'],[.35,'#253a51'],[1,'#101722']]);
    cv.strokeRoundRect(cx-r,cy-r,r*2,r*2,r,2.5,focused?'#c2f2ff':'#71bde0');
}
function control(cv,s,key,kind,cx,cy,size,run,glyph,long,color){
    const top=raisedY(cv,s,key,cx-size/2,cy-size/2,size,size,size/2);
    if(key==='player:toggle'||key==='mini:toggle')transportDisc(cv,cx,top+size/2,key==='mini:toggle'?27:46,s.focus===key);
    icon(cv,kind,cx,top+size/2,color||C.text,s.focus===key?glyph*1.08:glyph);
    hit(cv,s,key,cx-size/2,cy-size/2,size,size,run,null,long&&oHold(s,key,run,long));
}
let holdAction=null;
function oHold(s,key,tap,long){const action=holdAction;return action?(down,on)=>action(key,down,on,tap,long):undefined;}
function artwork(cv,s,item,x,y,size,radius){
    const cover=item && s.covers && s.covers[item.cover],r=item && item.type==='artist'?size/2:(radius==null?3:radius);
    cv.roundRect(x,y,size,size,r,'#1c222c');
    if(cover){if(s.nativeImages && cv.picture)cv.picture(cover.pid,x,y,size,size,r);else cv.image(cover.pid,x,y,size,size);}
    else{icon(cv,'wave',x+size/2,y+size/2,C.dim,Math.min(26,size*.2));}
    cv.strokeRoundRect(x,y,size,size,r,2,C.cover);
}
function eq(cv,s,x,y,color){for(let i=0;i<5;i++){const h=s.player.state==='playing'?7+(Math.sin(s.phase*2.8+i*1.6)+1)*9:6;cv.roundRect(x+i*6,y-h,3,h,1.5,color||C.accent);}}
function backdrop(cv,s,l){
    cv.fillRect(0,0,l.w,l.h,C.bg);
    if(s.mode==='player' && s.player.item){
        const cover=s.covers && s.covers[s.player.item.cover],dark=cover && cover.palette && cover.palette.dark;
        if(cover && cover.backdropPid){if(s.nativeImages && cv.picture)cv.picture(cover.backdropPid,0,0,l.w,l.h,0);else cv.image(cover.backdropPid,0,0,l.w,l.h);}
        else if(dark && cv.rampRect)cv.rampRect(0,0,l.w,l.h,0,[dark,C.bg],0,l.w);
        cv.quad([[0,0],[l.w*.47,0],[l.w*.29,l.h*.57],[0,l.h*.81]],'#6f82911a');
        cv.quad([[l.w*.47,0],[l.w*.68,0],[l.w*.74,l.h*.73],[l.w*.29,l.h*.57]],'#70818d10');
        cv.quad([[0,l.h],[l.w*.29,l.h*.57],[l.w*.58,l.h],[0,l.h]],'#0208113d');
    }else{
        cv.gradientRect(l.side,0,l.w-l.side,l.h,[[0,'#0c1017'],[1,'#141a24']]);
        if(s.mode==='home'){const x=l.side;
            cv.quad([[x+60,l.h],[x+330,0],[x+520,0],[x+250,l.h]],'#ffffff06');
            cv.quad([[x+520,l.h],[x+800,0],[x+830,0],[x+550,l.h]],'#ffffff05');}
    }
}
function sidebar(cv,s,a,l){
    const tx=Math.max(36,l.left+30),left=l.left+2,w=l.side-2;
    cv.fillRect(0,0,l.side,l.h,C.side);cv.fillRect(l.side-2,0,2,l.h,'#1d222b');
    NAV.forEach((row,i)=>{
        const y=48+i*Math.max(80,64/l.k+10),selected=s.mode===row[0] || row[0]==='collection' && ['liked','playlists','albums','container','downloads','queue'].indexOf(s.mode)>=0 || row[0]==='settings' && ['profile','offlineSettings'].indexOf(s.mode)>=0;
        const top=raisedY(cv,s,'nav:'+row[0],left,y,w-left,76,4);
        if(selected){cv.rampRect(left,y,w-left,76,0,['#2e8bef44','#2e8bef00'],left,w-left);cv.roundRect(left,y+6,8,64,2,C.accent);}
        label(cv,row[1],tx,top+49,31,selected?C.text:C.dim,w-tx-12,'label');hit(cv,s,'nav:'+row[0],left,y,w-left,76,()=>a.nav(row[0]));
    });
    const v=s.volume;if(v && v.available && (v.muted || typeof v.value==='number'))label(cv,v.muted?'BMW · звук выключен':'BMW · уровень '+v.value,tx,l.bottom-16,15,C.dim,w-tx);
}
function mini(cv,s,a,l){
    const p=s.player,item=p.item,y=l.h-88,cx=l.w/2,cy=y+40,barX=cx-230,barW=460;
    const metaRight=barX-92,coverX=Math.max(l.left+16,Math.min(l.side+44,metaRight-340));
    const textX=coverX+100,textW=metaRight-textX;
    cv.gradientRect(0,y,l.w,88,[[0,'#1a1f28'],[1,'#10141a']]);cv.fillRect(0,y,l.w,2,'#303744');
    const miniY=raisedY(cv,s,'mini:open',coverX,y+2,metaRight-coverX,84,4)-2;
    if(item)artwork(cv,s,item,coverX,miniY+2,86,0);else icon(cv,'wave',coverX+43,miniY+44,C.accent,23);
    label(cv,item?item.title:'Включи персональный эфир',textX,miniY+38,20,C.text,textW,'label');
    label(cv,item?(p.state==='error'?'Ошибка воспроизведения':p.buffering?'Буферизация…':p.state==='loading'?'Готовим трек…':item.artist):'Моя волна',textX,miniY+64,16,C.dim,textW);
    hit(cv,s,'mini:open',coverX,y+2,metaRight-coverX,84,item?a.openPlayer:a.wave);
    const busy=p.state==='playing'||p.state==='loading',has=!!item;
    control(cv,s,'mini:like','like',cx-208,cy,72,has?a.like:()=>{},19,null,has && item.liked?C.accent:C.dim);
    control(cv,s,'mini:previous','previous',cx-104,cy,72,has?a.previous:()=>{},22);
    control(cv,s,'mini:toggle',busy?'pause':'play',cx,cy,80,has?a.toggle:a.wave,28);
    control(cv,s,'mini:next','next',cx+104,cy,72,has?a.next:()=>{},22);
    control(cv,s,'mini:shuffle','shuffle',cx+208,cy,72,a.shuffle,20,null,p.shuffle?C.accent:C.dim);
    const ratio=has && p.total?Math.max(0,Math.min(1,p.elapsed/p.total)):0,py=y+68;
    cv.fillRect(0,l.h-4,l.w,4,'#232d3b');if(ratio)cv.fillRect(0,l.h-4,l.w*ratio,4,C.accent);
    if(has && p.total){label(cv,clock(p.elapsed),barX-14,py+8,19,C.dim,90,'num','right');label(cv,'-'+clock(Math.max(0,p.total-p.elapsed)),barX+barW+14,py+8,19,C.dim,90,'num');}
}
function lines2(cv,text,width){return cv.textWidth(String(text||''),42,opts('bold'))>width;}
function title(cv,s,text,x,y,width,size,align){
    const words=String(text||'').split(/\s+/),lines=[];let line='';
    words.forEach(word=>{if(line && cv.textWidth(line+' '+word,size,opts('bold'))>width){lines.push(line);line=word;}else line+=(line?' ':'')+word;});if(line)lines.push(line);
    if(!lines.length)lines.push('Без названия');label(cv,lines[0],x,y,size,C.text,width,'bold',align);if(lines[1])label(cv,lines.slice(1).join(' '),x,y+size*1.2,size,C.text,width,'bold',align);
    return Math.min(2,lines.length);
}
function home(cv,s,a,l){
    const item=s.player.item,x=l.side+44,y=96,rw=Math.min(430,Math.round(l.w*.245)),rx=l.w-32-rw,w=rx-40-x,h=l.bottom-y-40;
    // hero
    cv.card(x,y,w,h,22,[[0,'#1a385a'],[.46,'#10223a'],[1,'#0c182b']]);cv.strokeRoundRect(x,y,w,h,22,1.5,'#577591');
    if(!item && s.waveImageId){cv.alpha(.13);if(s.nativeImages && cv.picture)cv.picture(s.waveImageId,x,y,w,h,3);else cv.image(s.waveImageId,x,y,w,h);cv.alpha(1);}
    let tx=x+36,tw=w-72;
    if(item){
        const size=Math.min(250,h-64,w*.33),cyv=y+(h-size)/2;
        halo(cv,x+32,cyv,size,size,15);artwork(cv,s,item,x+32,cyv,size,15);tx=x+32+size+44;tw=x+w-28-tx;
    }
    const buttonY=y+h-84,paused=s.player.state==='paused';
    const artistY=Math.min(y+196,buttonY-(paused?50:16)),titleY=Math.min(y+150,artistY-46);
    const tag=!item || s.player.radio?'МОЯ ВОЛНА':'СЕЙЧАС ИГРАЕТ',tagW=cv.textWidth(tag,24,opts('label'))+36,tagY=Math.min(y+72,titleY-66);
    label(cv,tag,tx,tagY,24,'#dde6f2',tw-44,'label');
    for(let i=0;i<5;i++){const bh=s.player.state==='playing'?6+(Math.sin((s.phase||0)*2.8+i*1.6)+1)*6:4+(i%3)*4;cv.roundRect(tx+tagW-30+i*6,tagY-2-bh,4,bh,1,'#6e8fb5');}
    cv.fillRect(tx,tagY+12,tagW+4,3,'#2d6bc0');
    if(item){
        label(cv,item.title,tx,titleY,cv.textWidth(item.title,40,opts('bold'))>tw?33:40,C.text,tw,'bold');label(cv,item.artist,tx,artistY,32,C.dim,tw,'label');
        if(paused)label(cv,'На паузе',tx,artistY+31,20,C.dim,tw);
    }else title(cv,s,s.account.connected?'Музыка в дорогу':'Войди в свой аккаунт',tx,y+150,tw,44);
    if(item && !paused && buttonY-artistY>=30){
        const count=36,step=tw/count;
        for(let i=0;i<count;i++){
            const height=5+16*Math.abs(Math.sin(i*.72)*Math.cos(i*.19));
            cv.roundRect(tx+i*step,buttonY-14-height,Math.min(4,step*.6),height,1.5,'#69afe59e');
        }
    }
    button(cv,s,'wave',item?'Открыть плеер':s.account.connected?'Включить мою волну':'Войти и слушать',tx,buttonY,Math.min(tw,290),item?a.openPlayer:s.account.connected?a.wave:a.profile,true);
    // up next
    label(cv,'Дальше в эфире',rx,y-30,29,C.dim,rw,'label');
    const tiles=[{key:'wave',title:'Моя волна'}, {key:'premiere',title:'Премьера'},
        {key:'daily',title:'Плейлист дня'}, {key:'stash',title:'Тайник'}];
    const gap=s.account.plus===false?8:12,rh=Math.min(80,(l.bottom-y-2-gap*(tiles.length-1))/tiles.length);
    tiles.forEach((it,i)=>{
        const base=y+i*(rh+gap),ty=raisedY(cv,s,'home:tile:'+i,rx,base,rw,rh,3);panel(cv,rx,ty,rw,rh,13,1.5);
        if(s.focus==='home:tile:'+i)cv.roundRect(rx,ty,rw,rh,13,'#ffffff20');
        const row=s.homePersonal && s.homePersonal[it.key],subtitle=it.key==='wave'?'Персональный эфир':
            s.offline && s.offline.mode==='offline'?'Нужно подключение':row && row.loading?'Загружается…':
            row && row.error?'Нажмите, чтобы повторить':row && row.item?'Подборка Яндекса':'Подборка пока недоступна';
        if(it.key==='wave'){cv.card(rx+12,ty+12,56,56,2,[[0,'#3b7fd0'],[1,'#1b3f73']]);icon(cv,'wave',rx+40,ty+40,C.text,14);}
        else artwork(cv,s,row && row.item,rx+12,ty+12,56,2);
        label(cv,it.title,rx+88,ty+34,27,C.text,rw-104,'label');
        label(cv,subtitle,rx+88,ty+60,16,C.dim,rw-104,'label');
        hit(cv,s,'home:tile:'+i,rx,base,rw,rh,()=>it.key==='wave'?a.wave():a.personal(it.key));
    });
}
function player(cv,s,a,l){
    const p=s.player,item=p.item,g=G.player(s);
    backButton(cv,s,'player:back',g.x,Math.max(8,g.y-Math.max(56,64/l.k)-12),a,l);
    if(s.waveStarting || !item && p.state==='loading'){
        label(cv,'Подбираем музыку…',g.tx,210,32,C.text,g.tw);label(cv,'Моя волна скоро заиграет',g.tx,258,22,C.dim,g.tw);
        if(cv.arc)cv.arc(g.tx+30,318,23,27,(s.phase||0)*80,(s.phase||0)*80+100,C.accent);return;
    }
    if(!item){label(cv,p.state==='error'?p.error||'Не удалось включить музыку':'Сначала выбери трек',g.tx,210,28,C.dim,g.tw);button(cv,s,'wave',p.state==='error'?'Повторить':'Включить мою волну',g.tx,270,370,a.wave,true);return;}
    cv.roundRect(g.x+8,g.y+14,g.size-16,g.size-4,6,'#00000066');halo(cv,g.x,g.y,g.size,g.size,17);artwork(cv,s,item,g.x,g.y,g.size,17);
    const mid=g.tx+g.tw/2;
    const source=s.volume && s.volume.muted?'ЗВУК BMW ВЫКЛЮЧЕН':p.state==='error'?'ОШИБКА ВОСПРОИЗВЕДЕНИЯ':p.state==='paused'?'НА ПАУЗЕ':p.buffering?'Буферизация…':p.state==='loading'?'Готовим трек…':p.radio?'МОЯ ВОЛНА':p.context && p.context.section==='album'?'АЛЬБОМ':p.context && p.context.title?'ПЛЕЙЛИСТ · '+p.context.title:'ТВОЯ МУЗЫКА';
    label(cv,source,mid,90,20,'#9ccfea',g.tw-32,'label','center');
    cv.fillRect(mid-65,103,130,2,'#478bb6');
    const titleDy=raisedY(cv,s,'player:title',g.tx,112,g.tw,160,12)-112;
    const size=lines2(cv,item.title,g.tw)?34:42;
    title(cv,s,item.title,mid,titleDy+(size===34?151:177),g.tw,size,'center');
    label(cv,item.artist+(item.albumTitle?' · '+item.albumTitle:''),mid,titleDy+228,26,C.dim,g.tw,'label','center');
    hit(cv,s,'player:title',g.tx,112,g.tw,160,()=>{},null,oHold(s,'player:title',()=>{},()=>a.trackMenu(-1)));
    if(p.source){
        const quality=sourceText(p.source),bw=Math.min(g.tw,cv.textWidth(quality,18,opts('label'))+28);
        cv.card(mid-bw/2,261,bw,32,8,GLASS);
        cv.strokeRoundRect(mid-bw/2,261,bw,32,8,1,'#526072');
        label(cv,quality,mid,284,18,'#cbd7e2',bw-18,'label','center');
    }
    const preview=s.scrubMs!==null && s.scrubMs!==undefined,at=preview?s.scrubMs:p.elapsed||0,ratio=p.total?Math.max(0,Math.min(1,at/p.total)):0,y=raisedY(cv,s,'player:seek',g.tx,304,g.tw,64,4)+24;
    if(p.state==='loading')cv.alpha(.45);
    cv.roundRect(g.tx,y,g.tw,6,3,'#2a303a');cv.roundRect(g.tx,y,Math.max(1,g.tw*ratio),6,3,C.accent);cv.circle(g.tx+g.tw*ratio,y+3,14,C.glow);cv.circle(g.tx+g.tw*ratio,y+3,8,C.text);cv.alpha(1);

    label(cv,clock(at),g.tx,367,18,C.dim,120,'num');label(cv,'-'+clock(Math.max(0,(p.total||0)-at)),g.tx+g.tw,367,18,C.dim,98,'num','right');
    if(preview){panel(cv,g.tx+Math.max(0,Math.min(g.tw-100,g.tw*ratio-50)),y-45,100,32,3,1);label(cv,clock(at),g.tx+Math.max(50,Math.min(g.tw-50,g.tw*ratio)),y-22,18,C.text,88,'num','center');}
    hit(cv,s,'player:seek',g.tx,304,g.tw,64,a.scrubPress,a.scrubTurn);
    const cy=462,gap=Math.min(108,(g.tw-74)/4),centres=[mid-gap*2,mid-gap,mid,mid+gap,mid+gap*2];
    control(cv,s,'player:like','like',centres[0],cy,72,a.like,25,null,item.liked?C.accent:C.dim);
    control(cv,s,'player:previous','previous',centres[1],cy,72,a.previous,28);
    control(cv,s,'player:toggle',p.state==='playing'||p.state==='loading'?'pause':'play',centres[2],cy,96,a.toggle,38);
    if((p.state==='loading'||p.buffering) && cv.arc)cv.arc(centres[2],cy,50,54,(s.phase||0)*80,(s.phase||0)*80+100,C.accent);
    control(cv,s,'player:next','next',centres[3],cy,72,a.next,28);
    control(cv,s,'player:shuffle','shuffle',centres[4],cy,72,a.shuffle,25,oHold(s,'player:shuffle',a.shuffle,a.repeat)?a.repeat:null,p.shuffle?C.accent:C.dim);
    if(p.repeat==='all'||p.repeat==='one')label(cv,p.repeat==='one'?'↻ 1':'↻',centres[4]-13,cy+58,18,C.accent,50);
    if(p.state==='error'){
        panel(cv,g.qx,96,g.qw,344,3,1.5);
        label(cv,'Не удалось включить трек',g.qx+18,139,23,C.text,g.qw-36,'label');
        const text=String(p.error||'Ошибка воспроизведения'),lines=[];let current='';
        text.split(/\s+/).forEach(word=>{
            if(current && cv.textWidth(current+' '+word,20,opts('label'))>g.qw-36){lines.push(current);current=word;}
            else current+=(current?' ':'')+word;
        });
        lines.push(current);lines.slice(0,6).forEach((line,i)=>label(cv,line+(i===5&&lines.length>6?'…':''),g.qx+18,181+i*28,20,C.dim,g.qw-36));
        button(cv,s,'player:retry','Повторить',g.qx+18,350,g.qw-36,a.toggle,true);
        return;
    }
    const spacing=Math.max(68,64/l.k+2),headerY=Math.min(120,442-spacing*4-spacing/2),queueTop=headerY-spacing/2;
    cv.fillRect(g.qx-12,44,2,l.h-70,'#53607066');const moreY=raisedY(cv,s,'player:more',g.qx,queueTop,g.qw,spacing,3)-queueTop;label(cv,'Очередь',g.qx+20,headerY+moreY+9,26,C.dim,g.qw-80,'label');icon(cv,'more',g.qx+g.qw-34,headerY+moreY,C.dim,16);
    hit(cv,s,'player:more',g.qx,queueTop,g.qw,spacing,()=>a.trackMenu(-1));
    const queue=s.queue||[];for(let n=0;n<4;n++){
        const index=(p.index||0)+n+1,row=queue[index],cy=headerY+(n+1)*spacing,base=cy-spacing/2;if(!row)break;
        const ry=raisedY(cv,s,'player:queue:'+index,g.qx+12,base,g.qw-24,spacing,3)+spacing/2-24;
        cv.card(g.qx+10,ry-6,g.qw-20,60,11,GLASS);artwork(cv,s,row,g.qx+20,ry,48,2);label(cv,row.title,g.qx+82,ry+21,20,C.text,g.qw-102,'label');label(cv,row.artist,g.qx+82,ry+45,15,C.dim,g.qw-102);
        hit(cv,s,'player:queue:'+index,g.qx+12,cy-spacing/2,g.qw-24,spacing,()=>a.queueItem(index),null,oHold(s,'player:queue:'+index,()=>a.queueItem(index),()=>a.queueMenu(index)));
    }
    button(cv,s,'player:trackWave','Волна по треку',g.qx+16,456,g.qw-32,a.trackWave,false);
}
function skeleton(cv,s,l,box){
    const alpha=s.nativeImages ? .65+.25*Math.sin(s.phase||0) : .75;cv.alpha(alpha);
    for(let i=0;i<Math.min(5,box.count);i++){const y=box.y+i*box.row;cv.fillRect(box.x,y-5,box.w,1,C.rule);cv.roundRect(box.x+16,y+5,62,62,3,C.row);cv.roundRect(box.x+128,y+17,box.w*.4,16,3,C.row);cv.roundRect(box.x+128,y+45,box.w*.25,12,3,C.row);}cv.alpha(1);
}
function message(cv,s,a,l,text,error){
    const box=G.list(s),x=box.x,w=box.w,y=Math.max(box.y,(box.y+l.bottom-180)/2);panel(cv,x,y,w,180,3);
    label(cv,text,x+28,y+56,26,error?C.text:C.dim,w-56,'label');
    button(cv,s,error?'retry':'empty:wave',error?'Повторить':'Включить мою волну',x+28,y+92,320,error?a.retry:a.wave,true);
}
function table(cv,s,a,l){
    const box=G.list(s),items=s.mode==='queue'?s.queue||[]:s.items||[];
    if(s.loading && !items.length){skeleton(cv,s,l,box);return;}
    if(s.error){message(cv,s,a,l,s.error,true);return;}
    if(!items.length){message(cv,s,a,l,'Пока ничего нет',false);return;}
    items.slice(s.offset||0,(s.offset||0)+box.count).forEach((item,n)=>{
        const index=(s.offset||0)+n,base=box.y+n*box.row,y=raisedY(cv,s,'row:'+index,box.x,base,box.w,72,3),active=s.player.item && item.type==='track' && item.id===s.player.item.id;
        cv.fillRect(box.x,y-5,box.w,1,C.rule);
        if(active){cv.rampRect(box.x,y-4,box.w,box.row-1,0,['#2e8bef55','#2e8bef00'],box.x,box.w*.8);cv.roundRect(box.x,y-4,7,box.row-1,2,C.accent);}
        artwork(cv,s,item,box.x+18,y+4,62,item.type==='artist'?31:2);
        if(active)eq(cv,s,box.x+96,y+44,C.accent);else label(cv,String(index+1),box.x+96,y+46,26,C.dim,36,'num');
        const duration=item.type==='track'?clock(item.durationMs):'',textW=box.w-250;
        label(cv,item.title,box.x+144,y+33,29,item.available===false?C.dim:C.text,textW,'label');
        label(cv,item.available===false?'Недоступен':item.artist||item.description||'',box.x+144,y+61,22,C.dim,textW,'label');
        label(cv,duration,box.x+box.w-20,y+46,27,C.dim,100,'num','right');
        const tap=()=>a.item(index),hold=item.type==='track'?oHold(s,'row:'+index,tap,()=>a.trackMenu(index)):undefined;
        hit(cv,s,'row:'+index,box.x,base,box.w,72,tap,a.move,hold);
    });
    const max=Math.max(0,items.length-box.count),trackH=box.count*box.row-8;
    if(max){cv.roundRect(l.w-14,box.y,4,trackH,2,C.row);cv.roundRect(l.w-14,box.y+(s.offset||0)/Math.max(1,max)*(trackH-40),4,40,2,C.accent);}
}
function search(cv,s,a,l){
    const x=l.side+32,w=l.w-x-32,moving=!!s.moving;
    const top=raisedY(cv,s,'search:input',x,32,w,64,3);panel(cv,x,top,w,64,3,1.5);
    if(s.focus==='search:input')cv.roundRect(x,top,w,64,3,'#ffffff20');
    icon(cv,'search',x+36,top+32,moving?C.dim:C.accent,22);
    label(cv,s.query||'Найти музыку',x+70,top+41,24,moving?C.dim:s.query?C.text:C.dim,w-90,'label');
    hit(cv,s,'search:input',x,32,w,64,moving?()=>{}:a.search);
    if(moving)label(cv,'Поиск — на стоянке',x,122,18,C.dim,w);
    if(!s.query){
        label(cv,'Последние запросы',x,142,22,C.dim,w,'label');
        const history=(s.searchHistory||[]).slice(0,5),start=158,step=Math.max(60,64/l.k+4);
        const perColumn=Math.max(1,Math.floor((l.bottom-start)/step)),cols=Math.max(1,Math.ceil(history.length/perColumn)),cw=(w-20*(cols-1))/cols;
        history.forEach((query,i)=>{
            const bx=x+Math.floor(i/perColumn)*(cw+20),base=start+i%perColumn*step,y=raisedY(cv,s,'search:history:'+i,bx,base,cw,step-4,3);
            cv.fillRect(bx,y,cw,1,C.rule);icon(cv,'search',bx+28,y+step/2,C.dim,14);
            label(cv,query,bx+60,y+step/2+8,24,C.text,cw-76,'label');hit(cv,s,'search:history:'+i,bx,base,cw,step-4,()=>a.searchSaved(query));
        });
        return;
    }
    const kinds=[['track','Треки'],['album','Альбомы'],['artist','Артисты'],['playlist','Плейлисты']];
    kinds.forEach((entry,i)=>button(cv,s,'kind:'+entry[0],entry[1],x+i*164,moving?138:120,148,()=>a.kind(entry[0]),s.kind===entry[0],true));
    table(cv,s,a,l);
}
function collection(cv,s,a,l){
    const x0=l.side,box=G.list(s),nested=s.mode==='container',section=s.mode==='downloads'?'downloads':(s.section||'liked'),colW=316;
    if(s.mode==='queue'){label(cv,'Очередь',box.x,62,30,C.dim,box.w,'label');table(cv,s,a,l);return;}
    cv.fillRect(x0+colW,16,1,l.bottom-32,'#262c36');
    if(nested){
        const item=s.containerItem||{},cardH=l.bottom-96-24,size=Math.min(190,cardH-170),cx=x0+(colW-size)/2;
        backButton(cv,s,'container:back',x0+24,Math.max(8,84-Math.max(56,64/l.k)),a,l);
        artwork(cv,s,item,cx,96,size,3);label(cv,s.title||item.title,x0+28,96+size+40,26,C.text,colW-56,'label');
        button(cv,s,'container:play','Слушать',x0+24,l.bottom-84,172,()=>a.playContainer(false),true,true);control(cv,s,'container:shuffle','shuffle',x0+colW-62,l.bottom-60,64,()=>a.playContainer(true),22);
    }else{
        const rows=[['liked','Мне нравится','nav:liked',()=>a.collectionTab('liked'),s.likedCount],['playlists','Плейлисты','collection:playlists',()=>a.collectionTab('playlists')],['albums','Альбомы','collection:albums',()=>a.collectionTab('albums')],['downloads','Скачанное','nav:downloads',()=>a.nav('downloads'),(s.offline||{}).count]];
        rows.forEach((row,i)=>{
            const base=16+i*96,y=raisedY(cv,s,row[2],x0,base,colW,95,3),active=section===row[0];
            if(active){cv.rampRect(x0,y,colW,95,0,['#2e8bef40','#2e8bef00'],x0,colW);cv.roundRect(x0+2,y+6,8,83,2,C.accent);}
            label(cv,row[1],x0+44,y+60,33,C.text,colW-110,'label');
            if(typeof row[4]==='number')label(cv,String(row[4]),x0+colW-26,y+58,22,C.dim,70,'num','right');
            cv.fillRect(x0+40,y+95,colW-66,1,C.rule);hit(cv,s,row[2],x0,base,colW,95,row[3]);
        });
    }
    label(cv,nested?s.title:section==='playlists'?'Плейлисты':section==='albums'?'Альбомы':section==='downloads'?'На устройстве':'Любимые треки',box.x,62,30,C.dim,box.w,'label');
    table(cv,s,a,l);
}
const qrCodes=new WeakMap();
function drawQr(cv,auth,x,y,size){
    if(!qrCodes.has(auth)){
        let code=null;
        if(auth.url.length<=4096)try{code=QR.QrCode.encodeText(auth.url,QR.QrCode.Ecc.MEDIUM);}catch(e){/* An oversized official URL can exceed QR capacity. */}
        qrCodes.set(auth,code);
    }
    const code=qrCodes.get(auth);if(!code)return false;
    const cell=Math.floor(size/(code.size+8)),side=cell*(code.size+8),margin=Math.floor((size-side)/2);
    x+=margin;y+=margin;cv.fillRect(x,y,side,side,'#ffffff');
    for(let row=0;row<code.size;row++)for(let col=0;col<code.size;col++)if(code.getModule(col,row))cv.fillRect(x+(col+4)*cell,y+(row+4)*cell,cell,cell,'#000000');
    return true;
}
function login(cv,s,a,l){
    const x=Math.max(64,l.left+32),auth=s.auth||{},rx=l.w-400,y=100;
    title(cv,s,auth.state==='signed_in'?'Готово':'Войди в свой аккаунт',x,y+42,rx-x-64,40);
    label(cv,'Открой QR на телефоне и подтверди вход',x,y+144,22,C.dim,rx-x-64,'label');
    if(auth.state==='waiting' && officialUrl(auth.url)){
        label(cv,'Код:',x,y+204,22,C.dim,300,'label');label(cv,String(auth.code||''),x,y+266,48,C.accent,rx-x-64,'bold');
        cv.roundRect(rx,y,320,320,6,'#ffffff');
        if(!drawQr(cv,auth,rx+10,y+10,300)){
            panel(cv,rx,y,320,320,6);label(cv,'QR-код недоступен',rx+18,y+132,24,C.text,284,'label');
            button(cv,s,'auth:refresh','Обновить код',rx+24,y+180,272,a.authStart,true);
        }
        const left=Math.max(0,(auth.expires_at-Date.now())/1000);label(cv,'Код действует ещё '+Math.ceil(left)+' с',rx,y+354,18,C.dim,320,'label');
        cv.roundRect(rx,y+370,320,4,2,C.row);cv.roundRect(rx,y+370,Math.min(320,left/300*320),4,2,C.accent);
    }else{
        label(cv,auth.state==='starting'?'Запрашиваем код входа…':auth.error||'Музыка и коллекция будут доступны после входа',x,y+212,22,auth.error?C.danger:C.dim,rx-x-64,'label');
        button(cv,s,'auth:start',auth.state==='expired'?'Обновить код':auth.error?'Повторить':'Получить код входа',x,y+264,360,auth.state==='starting'?()=>{}:a.authStart,true);
        panel(cv,rx,y,320,320,3);
    }
    button(cv,s,'auth:cancel','Отмена',x,l.h-96,200,a.authCancel,false);
}
function settingCard(cv,s,key,titleText,subtitle,x,y,w,right){panel(cv,x,y,w,88,3,1.5);cv.roundRect(x,y+20,4,48,2,C.accent);label(cv,titleText,x+24,y+38,25,C.text,w-48-(right||0),'label');label(cv,subtitle,x+24,y+67,18,C.dim,w-48-(right||0),'label');}
function settings(cv,s,a,l){
    const x=l.side+32,w=l.w-x-32,cw=(w-24)/2;
    label(cv,'Звук и подключение',x,62,34,C.text,w,'label');
    settingCard(cv,s,'network','Сеть',s.networkError|| (s.network==='wireguard'?'Через WireGuard':'Без прокси'),x,96,cw,264);
    button(cv,s,'network:direct','Прямой',x+cw-264,116,118,()=>a.network('direct'),s.network==='direct',true);button(cv,s,'network:wireguard','WireGuard',x+cw-134,116,118,()=>a.network('wireguard'),s.network==='wireguard',true);
    settingCard(cv,s,'quality','Качество','Для следующих треков',x+cw+24,96,cw,216);
    button(cv,s,'quality:menu',s.quality==='lossless'?'FLAC / MP3 ›':'MP3 ›',x+2*cw-192,116,200,a.qualityMenu,false,true);
    settingCard(cv,s,'cache','Буфер','Занято '+Math.round((s.cacheBytes||0)/1048576)+' МиБ',x,208,cw,184);
    button(cv,s,'clear',s.cacheClearing?'Очищаем…':'Очистить',x+cw-176,228,160,s.cacheClearing?()=>{}:a.askClear,false,true);
    settingCard(cv,s,'account','Аккаунт',(s.account.name||'Яндекс')+(s.account.plus===true?' · Плюс':''),x+cw+24,208,cw,184);
    button(cv,s,'logout','Выйти',x+2*cw-152,228,160,a.askLogout,false,true,C.danger);
    settingCard(cv,s,'offline','Офлайн и скачивание',(s.offline && s.offline.count||0)+' треков на устройстве',x,320,w,220);
    button(cv,s,'settings:offline','Настроить ›',x+w-216,340,200,()=>a.nav('offlineSettings'),false,true);
}
function offlineSettings(cv,s,a,l){
    const o=s.offline||{},x=l.side+32,w=l.w-x-32,actionY=Math.min(400,l.bottom-64/l.k-4),limits=[250,500,1024,2048,3072,4096,0];
    label(cv,'Офлайн и скачивание',x,62,34,C.text,w,'label');
    button(cv,s,'offline:auto',o.enabled?'Автоскачивание лайков: вкл.':'Автоскачивание лайков: выкл.',x,102,w*.58,()=>a.offlineConfigure({enabled:!o.enabled}),o.enabled);
    button(cv,s,'offline:mode',o.mode==='offline'?'Офлайн-режим: вкл.':'Офлайн-режим: выкл.',x+w*.6,102,w*.4,()=>a.offlineConfigure({mode:o.mode==='offline'?'online':'offline'}),o.mode==='offline');
    label(cv,'Лимит автоматических загрузок',x,actionY<380?194:214,24,C.text,w,'label');
    const width=(w-72)/7;limits.forEach((value,i)=>button(cv,s,'offline:limit:'+value,value===0?'Без лимита':value<1024?value+' МБ':value/1024+' ГБ',x+i*(width+12),actionY<380?208:240,width,()=>a.offlineConfigure({limitMb:value}),o.limitMb===value,true));
    label(cv,'На устройстве: '+(o.count||0)+' треков · '+Math.round((o.usedBytes||0)/1048576)+' МиБ',x,actionY-58,22,C.dim,w,'label');
    label(cv,o.error||(o.progress && o.progress.phase!=='idle'?'Загружаем музыку…':'Ручные загрузки сохраняются отдельно от автолимита'),x,actionY-26,18,o.error?C.danger:C.dim,w,'label');
    button(cv,s,'offline:sync','Обновить избранное',x,actionY,(w-24)/2,a.offlineSync,true);button(cv,s,'offline:clear','Удалить скачанное',x+(w+24)/2,actionY,(w-24)/2,a.askOfflineClear,false);
}
function menu(cv,s,a,l){
    const m=s.menu;if(!m || m.native)return;
    cv.targets=[];cv.fillRect(l.left,0,l.w-l.left,l.h,'#050508dc');
    const entries=m.buttons||[],width=Math.min(900,l.w-l.left-64),rows=Math.ceil(entries.length/2),height=116+rows*72;
    const x=Math.max(l.left+32,(l.w-width)/2),y=Math.max(12,(l.h-height)/2);
    panel(cv,x,y,width,height,4,2);label(cv,m.title||m.item && m.item.title||'Трек',x+28,y+52,28,C.text,width-56,'label');
    if(m.item)label(cv,m.item.artist,x+28,y+82,18,C.dim,width-56,'label');
    entries.forEach((entry,i)=>{const bx=x+24+(i%2)*(width/2-12),by=y+100+Math.floor(i/2)*72;button(cv,s,'menu:'+entry.key,entry.label,bx,by,width/2-36,()=>a.menuAction(entry.key),!!entry.on,false,entry.danger?C.danger:undefined);});
}
function draw(raw,s,a){
    s.player=s.player||{state:'idle'};s.account=s.account||{connected:false};const l=G.layout(s),cv=G.canvas(raw,l.k);holdAction=a.hold||null;
    backdrop(cv,s,l);
    const full=s.mode==='player'||s.mode==='profile'&&!s.account.connected;
    if(!full)sidebar(cv,s,a,l);
    if(s.mode==='player')player(cv,s,a,l);
    else if(s.mode==='profile'&&!s.account.connected)login(cv,s,a,l);
    else if(s.mode==='home')home(cv,s,a,l);
    else if(s.mode==='search')search(cv,s,a,l);
    else if(s.mode==='settings'||s.mode==='profile')settings(cv,s,a,l);
    else if(s.mode==='offlineSettings')offlineSettings(cv,s,a,l);
    else collection(cv,s,a,l);
    if(!full){mini(cv,s,a,l);if(s.account.plus===false){cv.fillRect(l.side,l.h-132,l.w-l.side,44,'#2a2d38');label(cv,'Для полных треков нужен Яндекс Плюс',l.side+24,l.h-102,20,C.text,l.w-l.side-48,'label');}}
    if(!s.connected){panel(cv,l.side+64,l.h/2-46,l.w-l.side-128,92,3);label(cv,'Подключение к службе…',l.side+96,l.h/2+10,26,C.dim,l.w-l.side-192,'label');}
    const volume=s.volume;
    if(volume && volume.available && volume.until>Date.now() && (typeof volume.value==='number'||volume.muted)){
        const w=Math.min(440,l.w-l.left-48),x=Math.max(l.left+24,(l.w-w)/2),y=18;
        panel(cv,x,y,w,82,6,1.5);
        label(cv,volume.muted?'Звук выключен':'Громкость',x+22,y+29,20,C.text,w-90,'label');
        label(cv,volume.muted?'0':String(volume.value),x+w-22,y+29,22,C.text,70,'num','right');
        // Native main-volume units are displayed as received, never as percent.
        const max=Number.isFinite(volume.maximum)&&volume.maximum>0?volume.maximum:62;
        const level=volume.muted?0:Math.max(0,Number(volume.value)||0),width=w-44,ratio=Math.min(1,level/max);
        cv.roundRect(x+22,y+55,width,5,2.5,C.row);if(ratio)cv.roundRect(x+22,y+55,Math.max(3,width*ratio),5,2.5,C.accent);
        cv.circle(x+22+width*ratio,y+57.5,7,C.text);
    }
    if(s.notice){const x=Math.max(l.left+32,l.side+32);panel(cv,x,l.h-168,l.w-x-32,56,3,1.5);label(cv,s.notice,x+24,l.h-132,20,C.text,l.w-x-80,'label');}
    drawDateTime(cv,s,l);
    menu(cv,s,a,l);
    return raw;
}
module.exports={viewport:G.viewport,draw:draw,clock:clock,fit:fit,NAV:NAV,listBox:G.listBox,seekBox:G.seekBox,officialUrl:officialUrl,sourceText:sourceText,C:C};
