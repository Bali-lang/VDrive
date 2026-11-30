'use strict';
const assert = require('assert'), ui = require('./test_ui');
function selected(h, id) {
    assert.strictEqual(h.state.focus,'video:'+ui.item(id).id);
    const t=h.targets().find(t=>t.key===h.state.focus);
    assert(t && t.x>=110 && t.x+t.w<=1580,'rotary selection is fully on screen');
    ui.safeTargets(h);
}
(async()=>{
    const h=ui.harness();
    h.emit({ev:'feed',which:'home',items:Array.from({length:12},(_,i)=>ui.item(i)),next:'home-two'});
    assert(!h.targets().some(t=>/^page:/.test(t.key)),'recommendations have no page buttons');
    h.land('video:'+ui.item(0).id);h.attachController();
    for(let i=1;i<=9;i++){h.rotate(1);selected(h,i);assert.strictEqual(h.state.offset,Math.max(0,i-3));}
    assert.strictEqual(h.last('feed').cursor,'home-two');
    const requested=h.commandsOf('feed').length;
    h.rotate(2);selected(h,11);h.rotate(1);
    assert.strictEqual(h.state.focus,'feed:more');assert.strictEqual(h.commandsOf('feed').length,requested);
    h.emit({ev:'feed',which:'home',append:true,items:Array.from({length:13},(_,i)=>ui.item(i+11)),next:'home-three'});
    selected(h,12);assert.strictEqual(h.state.items.length,24,'cursor overlap is deduplicated');
    h.rotate(-7);selected(h,5);assert.strictEqual(h.state.offset,5,'reverse rotation scrolls one continuous row');
    h.knobPress();assert.strictEqual(h.last('play').id,ui.item(5).id);
    h.emit({ev:'state',state:'playing',id:ui.item(5).id});h.back();selected(h,5);
    assert.strictEqual(h.state.offset,5,'Back restores the tile and scroll position');

    h.press('nav:search');h.spellValue='BMW';h.press('search:input');await ui.flush(h);
    h.emit({ev:'results',q:'BMW',items:Array.from({length:12},(_,i)=>ui.item(i+20)),next:'search-two'});
    h.land('video:'+ui.item(20).id);h.controller.focusPage(h.state.focus);
    h.rotate(9);selected(h,29);assert.strictEqual(h.last('search').cursor,'search-two');
    h.emit({ev:'results',q:'BMW',append:true,items:[],error:'offline'});
    const before=h.commandsOf('search').length;
    h.rotate(2);selected(h,31);h.rotate(1);assert.strictEqual(h.state.focus,'feed:more');
    assert.strictEqual(h.commandsOf('search').length,before,'rotation does not repeatedly retry a failed request');
    h.knobPress();assert.strictEqual(h.commandsOf('search').length,before+1);
    assert.strictEqual(h.last('search').q,'BMW');assert.strictEqual(h.last('search').cursor,'search-two');
    h.emit({ev:'results',q:'BMW',append:true,items:[ui.item(31),ui.item(32)],next:null});
    selected(h,32);assert.strictEqual(h.state.items.length,13);
    assert(!h.targets().some(t=>t.key==='feed:more'||/^page:/.test(t.key)),'end of results has no page/loader target');

    const reverse=ui.harness();
    reverse.emit({ev:'feed',which:'home',items:Array.from({length:8},(_,i)=>ui.item(i+40)),next:'more'});
    reverse.land('video:'+ui.item(40).id);reverse.attachController();reverse.rotate(5);
    assert(reverse.state.loading);reverse.rotate(-4);selected(reverse,41);
    reverse.emit({ev:'feed',which:'home',append:true,items:Array.from({length:8},(_,i)=>ui.item(i+48)),next:null});
    selected(reverse,41);assert.strictEqual(reverse.state.offset,1,'background append never steals rotary focus');
    reverse.touch(1,300,250);reverse.touch(2,292,250);reverse.touch(2,270,250);reverse.touch(2,238,250);reverse.touch(2,230,250);reverse.touch(3,230,250);
    selected(reverse,42);assert(!reverse.last('play'),'a drag never opens a tile');
    reverse.land('video:'+ui.item(43).id,'pointer');assert.strictEqual(reverse.state.offset,1,'pointer does not scroll the row beneath itself');
    const pending=ui.harness();
    pending.emit({ev:'feed',which:'home',items:Array.from({length:8},(_,i)=>ui.item(i+60)),next:'pending-two'});
    pending.land('video:'+ui.item(65).id);assert(pending.state.loading);pending.press('video:'+ui.item(65).id);
    pending.emit({ev:'feed',which:'home',append:true,items:[ui.item(68)],next:null});
    pending.emit({ev:'state',state:'playing',id:ui.item(65).id});pending.back();
    assert.strictEqual(pending.last('feed').append,true);assert.strictEqual(pending.last('feed').cursor,'pending-two');
    assert.strictEqual(pending.state.items.length,8,'Back resumes pending append without replacing the visible catalogue');
    pending.emit({ev:'feed',which:'home',append:true,items:[ui.item(68)],next:null});selected(pending,65);
    const end=ui.harness();end.emit({ev:'feed',which:'home',items:[ui.item(80)],next:'duplicate'});end.land('feed:more');
    const queries=end.commandsOf('feed').length;
    end.emit({ev:'feed',which:'home',append:true,items:[ui.item(80)],next:'duplicate'});
    assert(!end.state.next);selected(end,80);assert.strictEqual(end.commandsOf('feed').length,queries,'unchanged duplicate cursor cannot create an endless load loop');
    console.log('PASS: real kit rotary/touch dispatch, continuous home/search tiles, forward/reverse/multiple detents, automatic cursor loading, overlap/EOF/error retry, no focus stealing, Back restores position, accumulated touch swipe');
})().catch(e=>{console.error(e.stack||e);process.exitCode=1;});
