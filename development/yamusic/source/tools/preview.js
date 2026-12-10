'use strict';
// Host-only synthetic fixtures. Every full UI frame uses the real Recorder.
const fs=require('fs'),path=require('path'),vm=require('vm'),Canvas=require('../kit/runtime/canvas').Canvas,Record=require('../kit/runtime/record'),view=require('../apps/maga_yamusic/view');
const dir=process.argv[2] || fs.mkdtempSync(path.join(require('os').tmpdir(),'yamusic-024-preview-'));if(!fs.existsSync(dir))fs.mkdirSync(dir);
const actions={},noop=()=>{};['profile','nav','wave','search','retry','back','item','move','scrubPress','scrubTurn','kind','openPlayer','toggle','next','previous','stop','seek','like','shuffle','repeat','authCancel','authStart','logout','network','clear','quality','trackMenu','menuAction','closeMenu'].forEach(k=>{actions[k]=noop;});
const names=['Ночной маршрут','Горизонт','Тихий город','Летний ветер','По дороге домой'],palettes=[['#603f7e','#c07b8d'],['#245167','#bdad88'],['#574676','#7b86a8'],['#436660','#d0ad73'],['#513b56','#dd9b7b']];
const covers={};
const items=names.map((title,i)=>{
 const cv=new Canvas(240,240);cv.gradientRect(0,0,240,240,[[0,palettes[i][0]],[1,palettes[i][1]]]);cv.circle(172,65,30,'#f5dbb1');cv.quad([[0,205],[80,92],[150,190],[0,240]],'#242535');cv.quad([[100,240],[205,115],[240,160],[240,240]],'#252536');cv.line(110,240,148,167,2,'#d5b8a2');cv.text('SYNTHETIC',16,31,17,'#ffffff',{literal:true});
 const row={type:'track',id:String(i+1),title:title,artist:['Демо-исполнитель','Демо-группа'][i%2],artistId:'77',durationMs:240000+i*21000,available:true,liked:i===0,cover:'demo:'+i};
 Record.setImage(i+8,240,240,cv.d);covers[row.cover]={pid:i+8,data:cv.d,palette:{dark:'#251e32',light:palettes[i][1]}};return row;
});
const player={state:'playing',item:items[0],elapsed:72000,total:240000,index:0,count:5,shuffle:false,repeat:'off',radio:true,source:{codec:'mp3',quality:'nq',requestedQuality:'lossless',measuredBitrateKbps:192,fallback:true}};
const base={mode:'home',section:'liked',items:items,queue:items,offset:0,page:0,more:false,query:'',kind:'track',title:'Мне нравится',account:{connected:true,name:'Демо-профиль',plus:true},auth:{state:'signed_in'},player:player,network:'direct',quality:'lossless',connected:true,loading:false,error:'',notice:'',focus:'wave',covers:covers,phase:0,transition:1,demo:true};
const scenarios={home:{},'home-paused':{player:Object.assign({},player,{state:'paused'})},'home-idle':{player:{state:'idle',item:null}},'home-guest':{account:{connected:false},player:{state:'idle',item:null}},player:{mode:'player',focus:'player:toggle'},liked:{mode:'liked',focus:'row:0'},search:{mode:'search',query:'Музыка в дорогу',focus:'row:1'},queue:{mode:'queue',focus:'row:2'},profile:{mode:'profile'},login:{mode:'profile',account:{connected:false},auth:{state:'waiting',url:'https://ya.ru/device?demo=not-a-login',code:'DEMO1234',expires_at:Date.now()+300000},focus:'auth:cancel'},settings:{mode:'settings',volume:{available:true}},'track-menu':{mode:'player',menu:{item:items[0]},focus:'menu:next'},volume:{mode:'player',volume:{available:true,value:13,sink:1,sinkName:'Основной звук',direction:1,until:Date.now()+30000}}};
for(const name of Object.keys(scenarios)){
 const viewport=view.viewport({full:true,w:1920,h:720,scale:1.2,touchX:84});
 const state=Object.assign({},base,scenarios[name],{viewport}),recorder=new Record.Recorder(viewport.w,viewport.h);recorder.own=true;
 const quad=recorder.quad;recorder.quad=function(points,color){if(points.length!==4)throw new Error('Recorder.quad needs exactly 4 points');return quad.call(this,points,color);};
 view.draw(recorder,state,actions);recorder.targets.forEach(t=>{if(t.x<viewport.touchLeft||t.y<0||t.x+t.w>viewport.w||t.y+t.h>viewport.h)throw new Error('Unsafe target '+name+' '+t.key);});
 const cv=new Canvas(viewport.w,viewport.h);Record.play(recorder.words(),cv);if(cv.d.every(v=>v===0||v===255))throw new Error("Empty preview");fs.writeFileSync(path.join(dir,name+'.png'),cv.png(6));
}
const widgetContext={module:{exports:{}},Buffer:Buffer,Array:Array,Math:Math,require:name=>{if(name==='./kit/canvas')return {Canvas:Canvas};throw new Error(name);}};
vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../apps/maga_yamusic/widget.js'),'utf8'),widgetContext);
for(const big of [false,true]){const cv=widgetContext.module.exports.draw(base,big);cv.fillRect(0,242,384,14,'#121826');cv.text('СИНТЕТИЧЕСКОЕ ПРЕВЬЮ · 0.2.4',24,253,11,'#ffdc68',{literal:true});fs.writeFileSync(path.join(dir,'widget-'+(big?'big':'small')+'.png'),cv.png(6));}
console.log((Object.keys(scenarios).length+2)+' labelled synthetic PNGs, native Recorder geometry and small/big PNG widgets: '+dir);
