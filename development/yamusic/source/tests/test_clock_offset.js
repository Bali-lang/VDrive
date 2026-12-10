'use strict';
const assert=require('assert'),ui=require('./test_ui');
const labels=[];
const h=ui.harness({onCanvas:cv=>{
    const text=cv.text;
    cv.text=function(value){labels.push(value);return text.apply(this,arguments);};
}});
try{
    for(const [local,expectedDate,expectedTime] of [
        [[2026,11,7,9,5],'07.12.2026','12:05'],
        [[2026,11,31,20,59],'31.12.2026','23:59'],
        [[2026,11,31,21,0],'01.01.2027','00:00'],
        [[2028,1,28,23,7],'29.02.2028','02:07']
    ]){
        const epoch=new Date(...local).getTime();
        h.advance(epoch-h.state.clockMinute*60000);
        h.actions.nav('settings');labels.length=0;h.frame();
        assert(labels.includes(expectedDate) && labels.includes(expectedTime),'clock at '+local.join('/'));
    }
}finally{h.close();}
console.log('PASS: MGU clock offset, month, year and leap-day rollover');
