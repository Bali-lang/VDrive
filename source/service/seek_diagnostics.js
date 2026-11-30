'use strict';
// Observations only. These explanations never authorize playback or change a
// route/file check. No paths, media IDs, titles, URLs or credentials are stored.
const fs=require('fs'),path=require('path'),ident=require('./audio_identity');
const MAX_LOG=256*1024,states=new WeakMap();
const number=v=>Number.isFinite(v) && v>=0?v:null;
const player=v=>typeof v==='string' && /^PLAYER_STATE_[A-Z_]{1,30}$/.test(v)?v:'UNKNOWN';
const fields=['listOfMainConnections','playerState','currentItemPath','currentItemTime','currentItemMetadata'];
function route(p,rows,id,confirmed,retain){
    if(!retain || rows!==undefined)p.routes=Array.isArray(rows)?rows.filter(r=>r && [1,1024].includes(r.sinkID)).slice(0,8).map(r=>({
        id:number(r.mainConnectionID),source:number(r.sourceID),sink:number(r.sinkID),
        state:Number.isInteger(r.connectionState)?r.connectionState:
            typeof r.connectionState==='string' && /^CS_[A-Z_]{1,30}$/.test(r.connectionState)?r.connectionState:'UNKNOWN'})):null;
    p.routeVisible=!!(p.routes && p.routes.some(r=>r.id===id && [2,'CS_CONNECTED'].includes(r.state)));
    p.routeConfirmed=confirmed===true;
}
function observe(p,s,h,previous,routeConfirmed){
    const meta=Array.isArray(s.meta)?s.meta:[],known=[h,previous].filter(Boolean);
    const meaningful=meta.filter(r=>r && r.value && typeof r.value.stringValue==='string' && r.value.stringValue);
    p.state=player(s.state);p.fileVisible=ident.exactPath(s.folders,h.file);
    p.metadataVisible=ident.provesFile(s.meta,h);p.descriptorVisible=ident.engineHasFile(h.file,h.opened);
    p.routeConfirmed=routeConfirmed===true;
    p.pathAvailable=Array.isArray(s.folders);p.metadataAvailable=Array.isArray(s.meta);
    p.pathEntries=p.pathAvailable?s.folders.length:null;
    p.pathConflict=ident.conflictsPath(s.folders,known);
    p.previousFileVisible=!!previous && ident.exactPath(s.folders,previous.file);
    p.samePreviousInode=!!(previous && previous.opened && h.opened &&
        previous.opened.dev===h.opened.dev && previous.opened.ino===h.opened.ino);
    p.time=s.time?{elapsed:number(s.time.elapsed),total:number(s.time.total)}:null;
    p.ackAgeMs=h.openAck?number(Date.now()-h.openAck.at):null;
    p.identityFields=meaningful.filter(r=>[16,'FILE_NAME',42,'DESCRIPTION'].includes(r.key)).map(r=>
        [16,'FILE_NAME'].includes(r.key)?'FILE_NAME':'DESCRIPTION');
    p.metadataConflict=meaningful.some(r=>[16,'FILE_NAME',42,'DESCRIPTION'].includes(r.key) &&
        !known.some(f=>ident.provesFile([r],f)));
    route(p,s.rows,h.id,routeConfirmed);
}
function step(p,event){
    if(!/^[a-z-]{1,32}$/.test(event))return;
    let state=states.get(p);
    if(!state){state={at:Date.now()};states.set(p,state);}
    const key=JSON.stringify([p.phase,event,p.state,p.routeConfirmed,p.fileVisible,p.metadataVisible,p.descriptorVisible]);
    p.result=event;
    if(state.key===key)return;
    state.key=key;
    p.trace=(p.trace || []).slice(-15).concat({afterMs:Math.max(0,Date.now()-state.at),phase:p.phase,result:event,
        state:p.state || null,time:p.time || null,route:p.routeConfirmed===true,
        path:p.fileVisible===true,metadata:p.metadataVisible===true,fd:p.descriptorVisible===true});
}
function readFailure(p,field){
    if(!fields.includes(field))return;
    p.readFailures=Array.from(new Set((p.readFailures || []).concat(field))).slice(0,5);
}
const labels={
    S_ROUTE:'Маршрут звука не подтверждён',S_FIELDS:'BMW не вернула путь или метаданные',
    S_PATH:'BMW сообщает другой аудиофайл',S_META:'Метаданные аудио не совпадают',
    S_FD:'Не найден дескриптор нового аудио',S_ID:'Имя нового аудио не подтверждено',
    S_CLOCK:'STOP с ненулевой позицией звука',S_INODE:'Новый файл совпадает с прежним',
    S_STATE:'Нужное состояние плеера не получено',S_ACK:'Подтверждение открытия устарело',
    S_TIMEOUT:'Истёк срок подтверждения звука',S_READ:'Не прочитано состояние BMW',
    S_POS:'Нужная позиция звука не подтверждена',S_OPEN:'Ошибка команды открытия звука',
    S_RESUME:'Продолжение звука не подтверждено',S_CANCEL:'Изменились условия перемотки',
    S_RESET:'BMW не освободила прежнее аудиоподключение'
};
function issue(p,message){
    message=String(message || '');p=p || {};
    let code;
    if(/Аудиоплеер не подтвердил перемотку/.test(message))code='S_POS';
    else if(p.readFailures && p.readFailures.length)code='S_READ';
    else if(p.kind==='fresh-seek' && p.phase==='route' &&
            ['retire-timeout','retire-refused','retire-unavailable'].includes(p.result))code='S_RESET';
    else if(p.kind==='fresh-seek' && p.phase==='route' && ['route-timeout','route-changed','route-unavailable'].includes(p.result))code='S_ROUTE';
    else if(/BMW не подтвердила открытие звука после перемотки/.test(message)){
        code={route:'S_ROUTE','unavailable-identity':'S_FIELDS','foreign-path':'S_PATH',
            'foreign-metadata':'S_META',cancelled:'S_CANCEL','read-error':'S_READ',
            confirmed:'S_CANCEL','new-stopped-file':'S_CANCEL'}[p.result];
        if(!code && p.result==='timeout'){
            if(p.descriptorVisible===false)code='S_FD';
            else if(p.fileVisible===false && p.metadataVisible===false)code='S_ID';
            else if(p.state==='PLAYER_STATE_STOP' && p.time && p.time.elapsed>0)code='S_CLOCK';
            else if(p.state==='PLAYER_STATE_STOP' && p.samePreviousInode)code='S_INODE';
            else if(p.ackAgeMs>=20000)code='S_ACK';
            else if(p.state && !['PLAYER_STATE_PLAY','PLAYER_STATE_PAUSE'].includes(p.state))code='S_STATE';
        }
        if(!code)code='S_TIMEOUT';
    }else if(/BMW не подтвердила продолжение звука после перемотки/.test(message))code='S_RESUME';
    else if(/Перемотка отменена|BMW изменила состояние аудиоплеера/.test(message) && p.kind==='fresh-seek')code='S_CANCEL';
    else if(p.kind==='fresh-seek' && p.phase==='open')code='S_OPEN';
    if(!code)return null;
    return {code,message:'['+code+'] '+labels[code],phase:p.phase || 'position'};
}
function details(record){
    const p=record.startup || {},time=p.time || {},yn=v=>v===true?'да':v===false?'нет':'нет данных';
    const lines=[record.error.message,'Запись: '+record.ref+' · версия '+record.version,
        'Этап: '+record.error.phase+' · проверка: '+(p.result || 'нет данных'),
        'Плеер: '+(p.state || 'нет данных').replace(/^PLAYER_STATE_/,'')+' · часы: '+
            (time.elapsed===undefined || time.elapsed===null?'?':time.elapsed)+' / '+
            (time.total===undefined || time.total===null?'?':time.total)+' мс',
        'Цель: '+(record.target===null?'нет данных':record.target+' мс'),
        'Маршрут подтверждён: '+yn(p.routeConfirmed)+' · дескриптор нового файла: '+yn(p.descriptorVisible),
        'Путь совпадает: '+yn(p.fileVisible)+' · метаданные совпадают: '+yn(p.metadataVisible)];
    if(p.readFailures && p.readFailures.length)lines.push('Не прочитано: '+p.readFailures.join(', '));
    if(p.continuity)lines.push('Намерение перемотки актуально: '+yn(p.continuity.requestCurrent),
        'Подтверждение маршрута отозвано: '+yn(p.continuity.grantRevoked));
    lines.push(record.historyWritten?'История: log/audio-seek.jsonl':'Не удалось записать историю в log/audio-seek.jsonl',
        'Эта запись показывает отказ проверки; первопричина ещё требует разбора.');
    return lines.join('\n');
}
function append(opts,record){
    if(!opts.logDir)return false;
    try{
        const line=JSON.stringify(record)+'\n',file=path.join(opts.logDir,'audio-seek.jsonl');
        if(Buffer.byteLength(line)>32768)return false;
        try{
            if(fs.statSync(file).size+Buffer.byteLength(line)>MAX_LOG){
                const old=file+'.1';try{fs.unlinkSync(old);}catch(e){if(e.code!=='ENOENT')throw e;}
                fs.renameSync(file,old);
            }
        }catch(e){if(e.code!=='ENOENT')throw e;}
        fs.appendFileSync(file,line,{mode:0o600});return true;
    }catch(e){return false;}
}
module.exports={route,observe,step,readFailure,issue,details,append};
