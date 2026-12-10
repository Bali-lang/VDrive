'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
const C={panel:'#0a0c11',text:'#f4f6f9'};
function triangle(cv,p,c){cv.quad([p[0],p[1],p[2],p[2]],c);}
function icon(cv,kind,cx,cy,color,size){
 const n=size||24,c=color||C.text;
 if(kind==='play')triangle(cv,[[cx-n*.35,cy-n*.65],[cx+n*.62,cy],[cx-n*.35,cy+n*.65]],c);
 else if(kind==='pause'){cv.roundRect(cx-n*.48,cy-n*.6,n*.3,n*1.2,2,c);cv.roundRect(cx+n*.18,cy-n*.6,n*.3,n*1.2,2,c);}
 else if(kind==='next'||kind==='previous'){const d=kind==='next'?1:-1;triangle(cv,[[cx-d*n*.46,cy-n*.55],[cx+d*n*.4,cy],[cx-d*n*.46,cy+n*.55]],c);cv.roundRect(cx+d*n*.57-2,cy-n*.55,4,n*1.1,2,c);}
 else if(kind==='like'){cv.circle(cx-n*.23,cy-n*.18,n*.32,c);cv.circle(cx+n*.23,cy-n*.18,n*.32,c);triangle(cv,[[cx-n*.53,cy-n*.06],[cx+n*.53,cy-n*.06],[cx,cy+n*.57]],c);}
 else if(kind==='queue'){for(let i=-1;i<=1;i++){cv.circle(cx-n*.6,cy+i*n*.45,2,c);cv.line(cx-n*.28,cy+i*n*.45,cx+n*.6,cy+i*n*.45,2.5,c);}}
 else if(kind==='download'){cv.line(cx,cy-n*.6,cx,cy+n*.2,3,c);triangle(cv,[[cx-n*.35,cy],[cx+n*.35,cy],[cx,cy+n*.42]],c);cv.line(cx-n*.55,cy+n*.6,cx+n*.55,cy+n*.6,3,c);}
 else if(kind==='shuffle'){cv.line(cx-n*.6,cy-n*.45,cx+n*.6,cy+n*.45,2.5,c);cv.line(cx-n*.6,cy+n*.45,cx+n*.6,cy-n*.45,2.5,c);cv.line(cx+n*.15,cy-n*.45,cx+n*.6,cy-n*.45,2.5,c);cv.line(cx+n*.6,cy-n*.45,cx+n*.6,cy,2.5,c);}
 else if(kind==='repeat'){cv.line(cx-n*.55,cy-n*.4,cx+n*.55,cy-n*.4,2.5,c);cv.line(cx+n*.55,cy-n*.4,cx+n*.55,cy+n*.4,2.5,c);cv.line(cx+n*.55,cy+n*.4,cx-n*.55,cy+n*.4,2.5,c);cv.line(cx-n*.55,cy+n*.4,cx-n*.55,cy-n*.1,2.5,c);triangle(cv,[[cx-n*.62,cy-n*.5],[cx-n*.28,cy-n*.1],[cx-n*.78,cy-n*.1]],c);}
 else if(kind==='stop')cv.roundRect(cx-n*.44,cy-n*.44,n*.88,n*.88,3,c);
 else if(kind==='more'){for(let i=-1;i<=1;i++)cv.circle(cx+i*n*.45,cy,2.8,c);}
 else if(kind==='search'){cv.strokeRoundRect(cx-n*.65,cy-n*.65,n,n,n*.5,2.5,c);cv.line(cx+n*.17,cy+n*.17,cx+n*.65,cy+n*.65,3,c);}
 else if(kind==='wave'){for(let i=-2;i<=2;i++)cv.roundRect(cx+i*n*.26-2,cy-(n*.65-Math.abs(i)*n*.18),4,2*(n*.65-Math.abs(i)*n*.18),2,c);}
 else if(kind==='album'){cv.circle(cx,cy,n*.66,c);cv.circle(cx,cy,n*.43,C.panel);cv.circle(cx,cy,n*.12,c);}
 else if(kind==='back'){cv.line(cx+n*.25,cy-n*.5,cx-n*.25,cy,3,c);cv.line(cx-n*.25,cy,cx+n*.25,cy+n*.5,3,c);}
 else if(kind==='gear'){cv.circle(cx,cy,n*.52,c);cv.circle(cx,cy,n*.25,C.panel);for(let i=0;i<6;i++){const a=i*Math.PI/3;cv.line(cx+Math.cos(a)*n*.43,cy+Math.sin(a)*n*.43,cx+Math.cos(a)*n*.7,cy+Math.sin(a)*n*.7,5,c);}}
}
module.exports={icon:icon};
