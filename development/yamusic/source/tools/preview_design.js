'use strict';
// Synthetic preview of the production canvas drawing, not a vehicle screenshot.
const fs=require('fs'),path=require('path'),Record=require('../kit/runtime/record'),Canvas=require('../kit/runtime/canvas').Canvas,View=require('../apps/maga_yamusic/view');
const dest=path.resolve(process.argv[2]||path.join(__dirname,'../../analysis/yamusic-design-previews'));if(!fs.existsSync(dest))fs.mkdirSync(dest);
const tracks=['Звезда по имени Солнце','Тёплый свет','Пока звучит музыка','Дорога домой','Летний вечер','Новый день'].map((title,i)=>({type:'track',id:String(i+1),title,artist:i?'Музыка в дорогу':'Кино',albumTitle:'Любимые песни',durationMs:240000,available:true,liked:i===0,cover:'fixture:'+i}));
const covers={};tracks.forEach((item,i)=>{
    const data=Buffer.alloc(128*128*4),colors=[[51,132,164],[109,86,175],[47,133,143],[165,66,89],[116,139,75],[65,96,154]],c=colors[i];
    for(let y=0;y<128;y++)for(let x=0;x<128;x++){const at=(y*128+x)*4,k=.3+.7*(x+y)/254;for(let n=0;n<3;n++)data[at+n]=Math.round(c[n]*k);data[at+3]=255;}
    Record.setImage(500+i,128,128,data);covers[item.cover]={pid:500+i,data:data};
});
const wave=require('../apps/maga_yamusic/wave_asset');Record.setImage(42,wave.w,wave.h,require('zlib').inflateSync(Buffer.from(wave.data,'base64')));
const actions=new Proxy({},{get:()=>()=>{}}),files=[];
for(const mode of ['home','player','search','collection','profile','settings','offlineSettings']){
    const state={mode,viewport:{w:1400,h:560,touchLeft:0},account:{connected:mode!=='profile',name:'Профиль',plus:true},connected:true,auth:{state:'waiting',url:'https://ya.ru/device',code:'ABCD',expires_at:Date.now()+240000},
        player:{state:'playing',item:tracks[0],elapsed:92000,total:240000,index:0,count:tracks.length,radio:true,repeat:'off',source:{codec:'flac'}},queue:tracks,items:tracks,offset:0,section:'liked',title:'Мне нравится',focus:mode==='player'?'player:toggle':'nav:'+mode,
        homePersonal:{premiere:{item:tracks[1]},daily:{item:tracks[2]},stash:{item:tracks[3]}},covers,waveImageId:42,nativeImages:false,phase:1,query:'дорога',kind:'track',scrubMs:null,homePlaylists:[{type:'playlist',id:'1:1',title:'В машину',cover:tracks[1].cover},{type:'playlist',id:'1:2',title:'Русский рок',cover:tracks[2].cover},{type:'playlist',id:'1:3',title:'Вечер',cover:tracks[3].cover}],likedCount:128,likedCover:tracks[0].cover,
        volume:{available:true,value:12},quality:'lossless',network:'direct',cacheBytes:14*1048576,offline:{enabled:true,limitMb:500,mode:'online',count:42,usedBytes:238*1048576,progress:{phase:'idle'},readyIds:['1','2']}};
    const recording=new Record.Recorder(1400,560);View.draw(recording,state,actions);const canvas=new Canvas(1400,560);Record.play(recording.words(),canvas);
    fs.writeFileSync(path.join(dest,mode+'.rgba'),canvas.d);fs.writeFileSync(path.join(dest,mode+'.targets.json'),JSON.stringify(recording.targets.map(t=>({key:t.key,x:t.x,y:t.y,w:t.w,h:t.h})),null,2));files.push(mode);
}
fs.writeFileSync(path.join(dest,'preview.json'),JSON.stringify({width:1400,height:560,synthetic:true,screens:files},null,2));console.log('Rendered '+files.length+' synthetic production-canvas previews in '+dest);
