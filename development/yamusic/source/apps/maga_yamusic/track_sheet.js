'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
function open(ctx,menu,onChoose,onClose){
    if(!ctx.sheet)return false;
    const Sheet=require('./kit/sheet'),sh={title:menu.title||menu.item && menu.item.title||'Трек',focus:0,controller:true};
    const listKey='yamusic:'+menu.kind;
    delete Sheet.list.scroll[listKey];
    sh.draw=function(cv,theme){
        const t=Object.assign({},theme,{bg:'#0b0c12',text:'#f7f5ef',dim:'#9c9eab',sel:'#2e8bef',accent:'#2e8bef'});
        cv.clear(t.bg);cv.text(require('./design_view').fit(cv,sh.title,26,cv.w-80,'bold'),40,34,26,t.text,{literal:true,font:'bold'});
        const rows=menu.buttons.map(entry=>({label:entry.label,kind:entry.on===undefined?'more':'radio',on:entry.on}));
        return Sheet.list(cv,t,listKey,rows,sh.focus,Sheet.TOP+12,sh.controller).map(rect=>Object.assign({},rect,{act:()=>{onChoose(menu.buttons[rect.i].key);return 'close';}}));
    };
    sh.scroll=dy=>{const pos=Sheet.list.scroll[listKey];if(pos){sh.controller=false;pos.y+=dy;pos.drag=true;}};
    sh.release=()=>{const pos=Sheet.list.scroll[listKey];if(pos)pos.drag=false;};
    sh.move=delta=>{sh.controller=true;sh.focus=Math.max(0,Math.min(menu.buttons.length-1,sh.focus+delta));};
    sh.press=()=>{const entry=menu.buttons[sh.focus];if(entry)onChoose(entry.key);return 'close';};
    sh.back=()=> 'close';sh.onClose=onClose;
    return ctx.sheet(sh);
}
module.exports={open:open};
