'use strict';
const assert=require('assert'),ui=require('./test_ui'),View=require('../apps/maga_vkvideo/view');
function playing(options){
    const h=ui.harness(options),item=ui.item(96);
    h.emit({ev:'feed',which:'home',items:[item]});h.press('video:'+item.id);
    h.emit({ev:'state',state:'playing',id:item.id,title:'Gesture test'});
    h.emit({ev:'time',elapsed:10000,total:600000});h.attachController();return h;
}
function point(h,fraction){const b=View.seekBar(h.state,h.controller.place);return [b.x-b.dx+b.w*fraction,b.y-b.dy+b.h/2];}
function touch(h,phase,p){h.touch(phase,p[0],p[1]);}
function rotaryDoesNotSeek(h){
    const before=h.commandsOf('seek').length,steps=h.controller._ring().length*2;
    assert(!h.targets().some(t=>t.key==='player:seek'),'timeline is excluded from controller focus');
    [1,-1].forEach(direction=>{
        for(let i=0;i<steps;i++){
            h.rotate(direction);
            assert.notStrictEqual(h.state.focus,'player:seek');
            assert.strictEqual(h.commandsOf('seek').length,before,'turning iDrive only moves focus');
        }
    });
}
(()=>{
    const settings={quality:'480'},h=playing({settings});
    rotaryDoesNotSeek(h);
    let count=h.commandsOf('seek').length;
    const middle=point(h,0.5);touch(h,1,middle);
    assert.strictEqual(h.state.scrubMs,300000);assert.strictEqual(h.commandsOf('seek').length,count,'finger down previews without flooding playback');
    h.emit({ev:'time',elapsed:12000,total:600000});assert.strictEqual(h.state.scrubMs,300000,'audio ticks do not overwrite the scrub preview');
    touch(h,3,middle);assert.strictEqual(h.last('seek').ms,300000);assert.strictEqual(h.state.scrubMs,null);
    touch(h,1,point(h,0.1));touch(h,2,point(h,0.8));
    assert.strictEqual(h.state.scrubMs,480000);assert.strictEqual(h.commandsOf('seek').length,count+1);
    touch(h,3,point(h,0.8));assert.strictEqual(h.last('seek').ms,480000);assert.strictEqual(h.commandsOf('seek').length,count+2);
    h.emit({ev:'state',state:'paused'});touch(h,1,point(h,0.25));touch(h,3,point(h,0.25));
    assert.strictEqual(h.last('seek').ms,150000);assert(!h.last('resume'),'paused scrubbing never resumes playback');
    touch(h,1,point(h,0.9));const far=point(h,1);far[0]+=500;touch(h,2,far);touch(h,3,far);
    assert.strictEqual(h.last('seek').ms,599000,'drag clamps to the end without triggering controls outside the bar');

    const beforePlay=h.commandsOf('play').length,beforeStop=h.commandsOf('stop').length;
    h.press('player:zoom');assert(h.state.videoFill);assert.strictEqual(settings.videoFill,true);
    assert(h.last('fill').on);assert.strictEqual(h.last('fill').rect,'1280x502');
    h.press('player:fullscreen');assert.strictEqual(h.last('fill').rect,'1280x424');
    h.press('player:zoom');assert(!h.state.videoFill);assert(!h.last('fill').on);assert.strictEqual(h.last('fill').rect,'1280x424');
    assert.strictEqual(h.commandsOf('play').length,beforePlay);assert.strictEqual(h.commandsOf('stop').length,beforeStop,'fit/fill never downloads again or stops audio');
    h.emit({ev:'state',state:'playing'});h.advance(5000);assert(!h.state.controlsVisible);
    count=h.commandsOf('seek').length;const full=point(h,0.75);
    touch(h,1,full);touch(h,3,full);assert(h.state.controlsVisible);assert.strictEqual(h.commandsOf('seek').length,count,'first hidden touch only wakes controls');
    const bar=point(h,0.75);touch(h,1,bar);h.advance(6000);assert(h.state.controlsVisible,'scrubbing pins the overlay');
    touch(h,2,point(h,0.4));touch(h,3,point(h,0.4));assert.strictEqual(h.last('seek').ms,240000);
    assert.strictEqual(h.commandsOf('seek').length,count+1,'one seek on release even after a long drag');
    rotaryDoesNotSeek(h);
    h.controller.focusPage('player:seek');h.rotate(1);
    assert.strictEqual(h.commandsOf('seek').length,count+1,'stale seek focus cannot send a rotary seek');
    h.advance(5000);assert(!h.state.controlsVisible);rotaryDoesNotSeek(h);

    const native=playing({place:{full:true,w:1920,h:720,scale:1.2,ox:24,oy:12},settings:{quality:'480',videoFill:true}});
    assert(native.last('play').fill);assert.strictEqual(native.last('play').rect,'996x390');
    native.press('player:fullscreen');assert.strictEqual(native.last('fill').rect,'1920x720');
    assert.deepStrictEqual(native.cv.videoFrames,[[1,0,0,1600,600,0]],'fill covers the complete native display, with controls outside the system touch strip');
    const n=point(native,0.5);touch(native,1,n);touch(native,3,n);assert.strictEqual(native.last('seek').ms,300000,'native scale and origin are converted correctly');
    touch(native,1,point(native,0.2));const seeks=native.commandsOf('seek').length;
    native.visibility(false,true);touch(native,3,n);assert.strictEqual(native.commandsOf('seek').length,seeks,'hidden app cancels an in-flight drag');
    native.visibility(true,true);assert(native.state.fullscreen,'showing the player restores the previous fullscreen view');
    touch(native,1,point(native,0.7));native.back();touch(native,3,n);assert.strictEqual(native.commandsOf('seek').length,seeks,'Back cancels a drag before changing layouts');
    touch(native,1,point(native,0.6));native.emit({ev:'state',state:'playing',id:ui.item(97).id});touch(native,3,n);
    assert.strictEqual(native.commandsOf('seek').length,seeks,'a late finger-up never seeks another video');
    const moving=playing({settings:{quality:'480'}});
    moving.emit({ev:'state',state:'preparing',seeking:true,id:moving.state.player.id,durationMs:600000});
    const target=point(moving,.6);touch(moving,1,target);touch(moving,3,target);
    assert.strictEqual(moving.last('seek').ms,360000);
    assert.strictEqual(moving.last('seek').id,moving.state.player.id);
    moving.emit({ev:'state',state:'preparing',seeking:false});
    const disabledSeeks=moving.commandsOf('seek').length;
    touch(moving,1,point(moving,.2));touch(moving,3,point(moving,.2));
    assert.strictEqual(moving.commandsOf('seek').length,disabledSeeks,'preparing a new video does not allow timeline seeking');
    console.log('PASS: touch-only timeline, tap/drag preview and one seek on release, no rotary seek through normal/fullscreen/hidden controls, pause, clamping, native touch coordinates, wake and cancellation, saved fit/fill without audio/refetch');
})();
