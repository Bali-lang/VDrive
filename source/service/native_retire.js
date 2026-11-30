'use strict';
// One close of an already proved stopped VDrive player. The caller provides
// its fresh file/source proof. Time alone never retires a native ID.
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const unwrap=(v,k)=>v && v[k]!==undefined?v[k]:v;
function gone(rows,id){
    if(!Array.isArray(rows))return false;
    const found=rows.filter(r=>r && r.mainConnectionID===id);
    return !found.length || found.length===1 && found[0].sourceID===1046 && found[0].sinkID===1024 &&
        [4,'CS_DISCONNECTED'].includes(found[0].connectionState);
}
async function close(opts,h,current,rows){
    if(!current())return false;
    const old=opts.drainingAudio;
    if(old && !gone(rows,old.id)){
        if(old.id===h.id && old.promise)return old.promise;
        throw new Error('BMW ещё закрывает предыдущее аудиоподключение');
    }
    const drain={id:h.id,grant:h.grant,persistent:true,role:h.role || 'own-file',until:Date.now()+9000};
    if(!current())return false;
    opts.drainingAudio=drain;
    const run=async()=>{
        const reply=await h.cc.callMethod('disconnect',{mainConnectionID:h.id},2500);
        if(!reply || !['E_OK',0].includes(reply.amError))throw new Error('BMW не подтвердила закрытие своего аудиоподключения');
        const until=Date.now()+5000;
        while(Date.now()<until){
            const rows=unwrap(await h.cc.getValue('listOfMainConnections',700),'listOfMainConnections');
            if(gone(rows,h.id)){
                if(opts.drainingAudio===drain)opts.drainingAudio=null;
                if(h.grant)h.grant.revoked=true;
                return true;
            }
            await sleep(75);
        }
        throw new Error('BMW не освободила своё аудиоподключение');
    };
    drain.promise=run();
    return drain.promise;
}
module.exports={close,gone};
