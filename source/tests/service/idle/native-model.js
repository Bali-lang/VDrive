'use strict';
const path=require('path'),fs=require('fs'),os=require('os');
// The native stopped player retains typed IDs and numeric flags without a file.
const captured={
    rows:[[1,129,387,'CS_CONNECTED'],[2,1046,1024,'CS_CONNECTED']],
    metadata:[
        ['TITLE','stringValue'],['ARTIST','stringValue'],['ARTIST_ID','id'],
        ['ALBUM','stringValue'],['ALBUM_ID','id'],['GENRE_ID','id'],
        ['ITEM_TYPE','numeric'],['FILE_ATTRIBUTES','numeric'],['COVER_FILE','stringValue']
    ]
};
const row=(id,state)=>({mainConnectionID:id,sourceID:1046,sinkID:1024,connectionState:state});
const snapshotRows=()=>captured.rows.map(r=>({mainConnectionID:r[0],sourceID:r[1],sinkID:r[2],connectionState:r[3]}));
const wait=t=>new Promise(r=>setTimeout(r,t));
function model(service,engine,kind){
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vk-idle-21-')),item=path.join(dir,'AAAAAAAAAAA');fs.mkdirSync(item);
    const first=path.join(item,'audio.head.m4a'),full=path.join(item,'audio.m4a');
    fs.writeFileSync(first,'media head inode');fs.writeFileSync(full,'media full inode');
    const lease=require(path.join(service,'audio_lease')),Audio=require(path.join(service,'player_core')).Audio;
    const opts={cacheDir:dir,stateDir:dir,log:()=>{},foregroundSkip:true,pinAudioHead:true,retireNativeAudio:true,routeNotifications:true};
    const a=new Audio(opts,{}),s={first,full,opts,a,current:true,visible:true,kind,calls:[],reads:{},routeReads:0,sourceEpoch:0,name:null,rows:snapshotRows()};
    const metadata=captured.metadata.map(r=>{
        const type=r[1],v={};
        v[type]=type==='stringValue'?'':type==='id'?Buffer.alloc(8):1;
        return {key:r[0],value:v};
    });
    s.state=kind==='foreign-playing'?'PLAYER_STATE_PLAY':kind==='paused'?'PLAYER_STATE_PAUSE':'PLAYER_STATE_STOP';
    s.time={elapsed:0,total:0};s.meta=metadata;s.path=[];
    if(kind==='foreign-path')s.path=[{name:'/foreign/music.m4a'}];
    if(kind==='foreign-title')s.meta=metadata.map(r=>r.key==='TITLE'?{key:'TITLE',value:{stringValue:'still selected'}}:r);
    if(kind==='foreign-file-meta')s.meta=metadata.concat([{key:'FILE_NAME',value:{stringValue:'/foreign/music.mp3'}}]);
    if(kind==='clock-total')s.time={elapsed:0,total:60000};
    if(kind==='clock-elapsed')s.time={elapsed:20,total:0};
    if(kind==='two-active')s.rows.push(row(3,2));
    if(kind==='duplicate')s.rows.push(row(2,4));
    function publish(rows){s.rows=rows;lease.observe(opts,rows);}
    publish(s.rows);
    s.publish=publish;
    s.touch=()=>{if(s.onTouch)s.onTouch();};
    a.cc={isAvailable:async()=>true,getValue:async k=>{
        if(k!=='listOfMainConnections')throw Error(k);
        s.routeReads++;s.touch();return s.rows.map(r=>Object.assign({},r));
    },callMethod:async(k,q)=>{
        s.calls.push({k,id:q.mainConnectionID});return {amError:'E_OK',mainConnectionID:2};
    }};
    a.mp={getValue:async k=>{
        s.reads[k]=(s.reads[k]||0)+1;
        if(s.onRead)await s.onRead(k);
        if(kind==='failed-'+k)throw Error('read unavailable');
        if(k==='currentItemMetadataConfig')return ['FILE_NAME','DESCRIPTION'];
        if(k==='playerState')return s.state;
        if(k==='currentItemMetadata')return s.meta;
        if(k==='currentItemPath')return s.path;
        if(k==='currentItemTime')return s.time;
        return [];
    },callMethod:async(k,q)=>{
        s.calls.push({k,button:q.button,path:q.path});
        if(k==='playFile'){
            if(s.onRequest)return s.onRequest(q.path);
            if(kind==='playfile-reject')return {EntError:'GENERAL_ERROR'};
            await s.playing(q.path);return {EntError:'OK'};
        }
        if(k==='sendButtonEvent' && q.button==='STOP'){
            await engine.open(null);s.state='PLAYER_STATE_STOP';s.name=null;s.path=[];s.meta=metadata;s.time={elapsed:0,total:0};
        }
        return {EntError:'OK'};
    }};
    s.playing=async f=>{
        await engine.open(f);s.state='PLAYER_STATE_PLAY';s.name=f;s.path=[{name:f}];
        s.meta=[{key:'FILE_NAME',value:{stringValue:f}}];s.time={elapsed:200,total:30000};
    };
    s.dispose=async()=>{s.current=false;publish([]);await engine.open(null);require('child_process').execFileSync('rm',['-rf','--',dir]);};
    return s;
}
module.exports={model,wait,captured,snapshotRows,row};
