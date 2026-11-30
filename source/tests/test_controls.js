'use strict';
const assert=require('assert'),ui=require('./test_ui');
function playing(options){
    const h=ui.harness(options);const item=ui.item(95);
    h.emit({ev:'feed',which:'home',items:[item]});h.press('video:'+item.id);
    h.emit({ev:'state',state:'playing',id:item.id,title:'Overlay test title'});
    h.emit({ev:'time',elapsed:12000,total:600000});h.attachController();h.press('player:fullscreen');return h;
}
function hidden(h){
    assert.strictEqual(h.state.controlsVisible,false);
    assert(h.state.fullscreen && h.state.videoVisible);
    assert.strictEqual(h.cv.textCalls.length,0,'hidden fullscreen contains no title, time or button captions');
    assert.strictEqual(h.cv.videoFrames.length,1,'video keeps rendering after controls disappear');
}
(()=>{
    const h=playing();h.advance(4999);assert(h.state.controlsVisible);h.emit({ev:'time',elapsed:15000,total:600000});
    h.advance(1);hidden(h);
    h.button('BTN_PLAY');assert(h.state.controlsVisible && h.state.fullscreen);assert(!h.last('pause'),'hidden HMI button only reveals controls');
    h.advance(5000);hidden(h);
    const count=h.commands.length;h.rotate(1);
    assert(h.state.controlsVisible && h.state.fullscreen);
    assert.strictEqual(h.commands.length,count,'first rotary detent only reveals controls');
    h.rotate(2);assert.strictEqual(h.state.focus,'player:toggle');
    h.advance(5000);hidden(h);h.knobPress();
    assert(h.state.controlsVisible);assert(!h.last('pause'),'first press cannot activate a hidden pause button');
    h.knobPress();assert(h.last('pause'));h.emit({ev:'state',state:'paused'});
    h.advance(9000);assert(h.state.controlsVisible,'paused controls stay available');
    h.knobPress();assert(h.last('resume'));h.emit({ev:'state',state:'playing'});
    h.advance(5000);hidden(h);
    const pauses=h.commandsOf('pause').length,stops=h.commandsOf('stop').length,seeks=h.commandsOf('seek').length;
    const center=()=>{const t=h.targets().find(t=>t.key==='player:toggle');return [t.x+t.w/2,t.y+t.h/2];};
    let p=center();h.touch(1,p[0],p[1]);assert(h.state.controlsVisible);h.advance(6000);assert(h.state.controlsVisible,'held touch keeps controls visible');
    h.touch(3,p[0],p[1]);
    assert.strictEqual(h.commandsOf('pause').length,pauses);assert.strictEqual(h.commandsOf('stop').length,stops);assert.strictEqual(h.commandsOf('seek').length,seeks);
    p=center();h.touch(1,p[0],p[1]);h.touch(3,p[0],p[1]);assert.strictEqual(h.commandsOf('pause').length,pauses+1,'second intentional tap works');
    h.emit({ev:'state',state:'playing',buffering:true});h.advance(6000);assert(h.state.controlsVisible,'buffering keeps controls/status visible');
    h.emit({ev:'state',state:'playing',buffering:false});h.advance(4999);assert(h.state.controlsVisible);h.advance(1);hidden(h);
    assert(h.back());assert(!h.state.fullscreen,'Back exits even with controls hidden');

    const native=playing({place:{full:true,w:1920,h:720,scale:1.2,ox:24,oy:12}});
    native.advance(5000);hidden(native);assert.deepStrictEqual(native.cv.videoFrames,[[1,0,0,1600,600,0]]);
    assert.strictEqual(native.cv.chrome,null);
    native.touch(1,600,300);native.touch(3,600,300);assert(native.state.controlsVisible);
    assert(!native.last('pause')&&!native.last('stop'),'scaled touch only wakes the overlay');
    native.advance(5000);hidden(native);native.visibility(false,true);
    assert(!native.state.videoVisible && !native.state.fullscreen);assert.strictEqual(native.last('video').on,false);
    console.log('PASS: 5-second fullscreen overlay, real rotary/press/touch wake without hidden actions, held gestures, pause/buffering recovery, Back, scaled native viewport and foreground video guard');
})();
