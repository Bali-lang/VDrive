'use strict';
const fs=require('fs'),path=require('path'),Canvas=require('../kit/runtime/canvas').Canvas;
const cv=new Canvas(140,140);cv.roundRect(14,14,112,112,30,'#ffdc68');
[24,44,66,44,24].forEach((height,i)=>cv.roundRect(39+i*14,70-height/2,8,height,4,'#25212c'));
fs.writeFileSync(path.join(__dirname,'../apps/maga_yamusic/icon.png'),cv.png(9));
