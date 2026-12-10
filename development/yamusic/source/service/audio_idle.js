'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// A connected OAP transport is not evidence that a file is playing.
const fs=require('fs');
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const dead=r=>r.connectionState===4||r.connectionState==='CS_DISCONNECTED';
const smartx='/run/smartx/smartx_MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL_p.lock';
function engineIdle(){
    try{
        const engines=fs.readdirSync('/proc').filter(p=>{
            try{return /^\d+$/.test(p)&&fs.readFileSync('/proc/'+p+'/comm','utf8').trim()==='mediaengine';}catch(e){return false;}
        });
        if(engines.length!==1)return false;
        const pid=engines[0],dir='/proc/'+pid+'/fd/';
        for(const n of fs.readdirSync(dir)){
            const fd=dir+n,st=fs.statSync(fd);if(!st.isFile())continue;
            const name=fs.readlinkSync(fd);
            if(name==='/dlt_message_queue.'+pid)continue;
            if(name===smartx&&st.size===4){const known=fs.lstatSync(smartx);if(known.isFile()&&known.dev===st.dev&&known.ino===st.ino)continue;}
            return false;
        }
        return true;
    }catch(e){return false;}
}
function idle(s,id){
    if(!s||!Array.isArray(s.rows)||s.state!=='PLAYER_STATE_STOP'||!Array.isArray(s.meta)||!s.time||
            s.time.elapsed!==0||[0,1].indexOf(s.time.total)<0)return false;
    const active=s.rows.filter(r=>r&&!dead(r)&&(r.sourceID===1046||r.sinkID===1024||r.sinkID===1));
    if(active.length!==1)return false;
    const row=active[0];
    if(row.sourceID!==1046||row.sinkID!==1024||row.mainConnectionID!==id||
            [2,'CS_CONNECTED'].indexOf(row.connectionState)<0)return false;
    if(typeof s.paths==='string'?s.paths!=='':!Array.isArray(s.paths)||s.paths.length!==0)return false;
    return !s.meta.some(r=>r&&r.value&&typeof r.value.stringValue==='string'&&r.value.stringValue.length);
}
async function probe(read,current,id){
    if(!Number.isInteger(id)||!current())return false;
    const first=await read();if(!current()||!idle(first,id)||!engineIdle())return false;
    await wait(120);
    const last=await read();return current()&&idle(last,id)&&engineIdle();
}
module.exports={idle,engineIdle,probe};
