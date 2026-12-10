'use strict';
const assert=require('assert'),UI=require('./test_ui'),fs=require('fs'),path=require('path');
const View=require('../apps/maga_yamusic/view'),Recorder=require('../kit/runtime/record').Recorder,G=require('../apps/maga_yamusic/design_layout');
const labels=[],h=UI.harness({onCanvas:cv=>{const draw=cv.text;cv.text=function(value){labels.push(value);return draw.apply(this,arguments);};}});
try{
    h.emit({ev:'player',state:'playing',item:UI.track(1),generation:10});
    const until=Date.now()+3500;
    for(const mode of ['home','player','settings']){
        h.state.mode=mode;const targets=h.frame().targets.map(row=>row.key).join('|');labels.length=0;
        h.emit({ev:'volume',available:true,value:12,until});const frame=h.frame();
        assert(labels.includes('Громкость'),'volume popup missing on '+mode);assert(labels.includes('12'));
        assert.strictEqual(frame.targets.map(row=>row.key).join('|'),targets,'volume display must not capture rotary focus');
    }
    h.advance(2000);h.emit({ev:'volume',available:true,value:15,until:until+2000});h.advance(2000);labels.length=0;
    h.frame();assert(h.state.volume.until>0,'another volume step extends popup lifetime');
    h.advance(1600);labels.length=0;h.frame();assert.strictEqual(h.state.volume.until,0);assert(!labels.includes('Громкость'),'popup does not disappear after 3.5 seconds');
    h.emit({ev:'volume',available:true,value:0,muted:true,until:until+6000});labels.length=0;h.frame();assert(labels.includes('Звук выключен'));
    assert(!h.commands.some(row=>row.cmd==='pause'||row.cmd==='resume'),'GUI cannot bypass the native volume ownership guard');
    const spec=JSON.parse(fs.readFileSync(path.join(__dirname,'../apps/maga_yamusic/app.json'),'utf8'));
    assert.strictEqual(spec.id,'maga_yamusic');assert.strictEqual(spec.title,'ЯDrive');assert.strictEqual(spec.startWidget.cells.Title[0],'ЯDrive');
    console.log('PASS: ЯDrive title/widget, volume popup on home/player/settings, unchanged iDrive targets, extended 3.5-second lifetime and mute status');
}finally{h.close();}
for(const level of [0,31,62]){
    const state={mode:'settings',viewport:{w:1600,h:520,touchLeft:0},account:{connected:true},connected:true,player:{state:'idle'},volume:{available:true,value:level,until:Date.now()+3500}};
    const cv=new Recorder(1600,520),points=[],circle=cv.circle;
    cv.circle=function(x,y,r,c){points.push({x,y,r,c});return circle.apply(this,arguments);};
    View.draw(cv,state,{});const knob=points[points.length-1],layout=G.layout(state),width=440,x=(layout.w-width)/2;
    assert(Math.abs(knob.x-(x+22+(width-44)*level/62)*layout.k)<0.001,'native62 must fill the complete rail, level='+level);
}
