'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// Coordinates follow the supplied 1400x560 concept, with one uniform scale.
function viewport(place){
    // The standard RHMI graphic surface is fixed at 1600x520. The concept is
    // scaled inside that surface; full layouts use the renderer's placement.
    if(!place || !place.full)return {w:1600,h:520,touchLeft:0};
    return {w:Math.round(place.w/place.scale),h:Math.round(place.h/place.scale),touchLeft:Math.ceil((place.touchX||0)/place.scale)};
}
function layout(state){
    const v=state && state.viewport || viewport(null),k=Math.min(v.w/1400,v.h/560);
    const w=v.w/k,h=v.h/k,left=(v.touchLeft||0)/k,side=Math.max(250,left+196);
    return {w:w,h:h,k:k,left:left,side:side,bottom:h-88-(state && state.account && state.account.plus===false?44:0)};
}
function list(state){
    const l=layout(state),search=state && state.mode==='search',queue=state && state.mode==='queue';
    const x=l.side+32+(search||queue?0:324),y=search?(state.moving?224:200):96,row=80;
    return {x:x,y:y,w:Math.max(160,l.w-x-32),row:row,count:Math.max(1,Math.floor((l.bottom-y-16)/row))};
}
function player(state){
    const l=layout(state),x=Math.max(32,l.left+24),size=Math.min(380,l.h-120),queueW=340;
    const tx=x+size+40,qx=l.w-queueW-32;
    return {x:x,y:(l.h-size)/2,size:size,tx:tx,tw:Math.max(320,qx-tx-32),qx:qx,qw:queueW};
}
function physical(box,state){const k=layout(state).k;const out={};Object.keys(box).forEach(key=>{out[key]=key==='count'?box[key]:box[key]*k;});return out;}
function listBox(state){return physical(list(state),state);}
function seekBox(state){const p=player(state);return physical({x:p.tx,y:304,w:p.tw,h:64},state);}
function canvas(raw,k){
    const cv={};
    const positions={fillRect:[0,1,2,3],roundRect:[0,1,2,3,4],strokeRoundRect:[0,1,2,3,4,5],
        circle:[0,1,2],line:[0,1,2,3,4],clip:[0,1,2,3],rampRect:[0,1,2,3,4,6,7],gradientRect:[0,1,2,3],card:[0,1,2,3,4],
        image:[1,2,3,4],picture:[1,2,3,4,5],arc:[0,1,2,3]};
    Object.keys(positions).forEach(name=>{if(raw[name])cv[name]=function(){const args=Array.prototype.slice.call(arguments);positions[name].forEach(i=>{if(typeof args[i]==='number')args[i]*=k;});return raw[name].apply(raw,args);};});
    cv.quad=(points,color)=>raw.quad(points.map(p=>[p[0]*k,p[1]*k]),color);
    cv.text=(text,x,y,size,color,opts)=>raw.text(text,x*k,y*k,size*k,color,opts);
    cv.textWidth=(text,size,opts)=>raw.textWidth(text,size*k,opts)/k;
    cv.target=(x,y,w,h,run,key,r,turn,hold)=>raw.target(x*k,y*k,w*k,h*k,run,key,r*k,turn,hold);
    cv.alpha=value=>{if(raw.alpha)raw.alpha(value);};cv.noclip=()=>{if(raw.noclip)raw.noclip();};
    Object.defineProperty(cv,'targets',{get:()=>raw.targets,set:value=>{raw.targets=value;}});
    return cv;
}
module.exports={viewport:viewport,layout:layout,list:list,player:player,listBox:listBox,seekBox:seekBox,canvas:canvas};
