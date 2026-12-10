'use strict';
const assert=require('assert');
const Recorder=require('../kit/runtime/record').Recorder;
const View=require('../apps/maga_yamusic/view');

const track={type:'track',id:'1',title:'Текущий трек',artist:'Артист',cover:'art'};
const playlists=['Первый','Второй','Третий'].map((title,i)=>({type:'playlist',id:String(i+2),title:title}));
const viewports=[
    {w:1600,h:600,touchLeft:70},{w:1600,h:520,touchLeft:0},
    {w:1600,h:520,touchLeft:70},{w:1280,h:480,touchLeft:70},{w:1400,h:560,touchLeft:84}
];

function frame(viewport,mode,plus,player) {
    const cv=new Recorder(viewport.w,viewport.h),texts=[],pictures=[],bars=[],calls=[];
    const state={mode:mode,viewport:viewport,account:{connected:true,plus:plus},connected:true,player:player,
        items:[],covers:{art:{pid:9001}},nativeImages:true,homePlaylists:playlists,phase:0,focus:'wave'};
    const actions={};
    ['like','previous','toggle','next','shuffle','openPlayer','wave','nav','openContainer','personal'].forEach(key=>{
        actions[key]=arg=>calls.push([key,arg && arg.id || arg]);
    });
    const text=cv.text,picture=cv.picture,gradient=cv.gradientRect,fill=cv.fillRect;
    cv.text=function(value,x,y,size,color,options){
        texts.push({value:value,x:x,y:y,size:size,width:this.textWidth(value,size,options)});
        return text.apply(this,arguments);
    };
    cv.picture=function(pid,x,y,w,h){pictures.push({pid:pid,x:x,y:y,w:w,h:h});return picture.apply(this,arguments);};
    cv.gradientRect=function(x,y,w,h){if(x===0 && Math.abs(w-viewport.w)<0.01)bars.push({x:x,y:y,w:w,h:h});return gradient.apply(this,arguments);};
    cv.fillRect=function(x,y,w,h){
        if(x>0 && bars.length && Math.abs(y+h-bars[0].y)<0.01 && Math.abs(x+w-viewport.w)<0.01)bars.push({x:x,y:y,w:w,h:h});
        return fill.apply(this,arguments);
    };
    View.draw(cv,state,actions);
    const target=key=>{const matches=cv.targets.filter(t=>t.key===key);assert.strictEqual(matches.length,1,key);return matches[0];};
    return {cv:cv,texts:texts,pictures:pictures,bars:bars,calls:calls,target:target};
}
function overlaps(a,b) {
    return Math.min(a.x+a.w,b.x+b.w)-Math.max(a.x,b.x)>0.01 &&
        Math.min(a.y+a.h,b.y+b.h)-Math.max(a.y,b.y)>0.01;
}
function checkMini(f,viewport,subtitle) {
    const targets=f.cv.targets.filter(t=>t.key.indexOf('mini:')===0);
    const panel=f.bars[0],open=f.target('mini:open');
    assert.strictEqual(targets.length,6);
    const cover=f.pictures.find(p=>p.pid===9001 && p.y>=panel.y);
    assert(cover && cover.x>=open.x-0.01 && cover.x+cover.w<=open.x+open.w+0.01,'cover opens player');
    [track.title,subtitle].forEach(value=>{
        const text=f.texts.find(t=>t.value===value && t.y-t.size>=panel.y);
        assert(text && text.x>=open.x && text.x+text.width<=open.x+open.w+0.01,'mini-player text inside open target: '+value);
    });
    const handlers={open:'openPlayer',like:'like',previous:'previous',toggle:'toggle',next:'next',shuffle:'shuffle'};
    targets.forEach((t,index)=>{
        assert(t.x>=viewport.touchLeft && t.x+t.w<=viewport.w+0.01 && t.y>=panel.y-0.01 && t.y+t.h<=viewport.h+0.01,t.key+' inside mini-player');
        for(const other of targets.slice(index+1))assert(!overlaps(t,other),t.key+' overlaps '+other.key);
        t.run();
        assert.strictEqual(f.calls.pop()[0],handlers[t.key.slice(5)]);
    });
}
for(const viewport of viewports) {
    for(const plus of [true,false]){
        const player={item:track,state:'paused',elapsed:60000,total:180000,index:0};
        const f=frame(viewport,'home',plus,player);
        checkMini(f,viewport,track.artist);
        const home=f.cv.targets.filter(t=>t.key.indexOf('home:')===0 || t.key==='wave');
        const limit=plus?f.bars[0].y:f.bars[1].y;
        home.forEach((t,i)=>{
            assert(t.y+t.h<=limit+0.01,t.key+' under a banner or mini-player');
            for(const other of home.slice(i+1))assert(!overlaps(t,other),t.key+' overlaps '+other.key);
        });
        const cta=f.target('wave');
        assert(!f.cv.targets.some(t=>t.key==='home:player'),'hero must not add a redundant rotary stop above the player button');
        const captions=['СЕЙЧАС ИГРАЕТ',track.title,track.artist,'На паузе'].map(value=>{
            const text=f.texts.find(t=>t.value===value && t.y<limit);assert(text,'hero '+value);return text;
        });
        for(let i=1;i<captions.length;i++)assert(captions[i].y-captions[i].size>=captions[i-1].y,'overlapping hero labels');
        assert(captions[3].y+captions[3].size*.2<=cta.y,'pause label overlaps player button');
        assert(!f.cv.targets.some(t=>t.key==='home:collection'));
        assert(!f.texts.some(t=>t.value.startsWith('Открыть коллекцию')));
        cta.run();f.target('nav:collection').run();
        for(let i=0;i<4;i++)f.target('home:tile:'+i).run();
        assert.deepStrictEqual(f.calls,[['openPlayer',undefined],['nav','collection'],['wave',undefined],
            ['personal','premiere'],['personal','daily'],['personal','stash']]);
        const search=frame(viewport,'search',plus,Object.assign({},player,{state:'loading'}));
        checkMini(search,viewport,'Готовим трек…');
        const settings=frame(viewport,'settings',plus,Object.assign({},player,{state:'playing',buffering:true}));
        checkMini(settings,viewport,'Буферизация…');
    }
}
console.log('PASS: BMW mini-player metadata, states, touch and rotary actions; home focus targets, captions and four playlists across display sizes and Plus states');
