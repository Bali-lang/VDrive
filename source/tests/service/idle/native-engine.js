'use strict';
const cp=require('child_process'),readline=require('readline');
module.exports=function engine(){
    const child=cp.spawn('python3',['-I','-u','-c',[
        'import ctypes,sys','ctypes.CDLL(None).prctl(15,b"mediaengine",0,0,0)','files={}','print("ready",flush=True)',
        'for s in sys.stdin:',' key,sep,p=s.rstrip("\\n").partition(":")',
        ' if key in files: files.pop(key).close()',' if p: files[key]=open(p,"rb")',' print("ack",flush=True)'
    ].join('\n')]);
    const lines=readline.createInterface({input:child.stdout}),wait=[];
    const ready=new Promise((r,j)=>{wait.push(r);child.once('error',j);});
    lines.on('line',()=>{if(wait.length)wait.shift()();});
    return {ready,open(p,key){return new Promise(r=>{wait.push(r);child.stdin.write((key||'audio')+':'+(p||'')+'\n');});},
        close(){const done=new Promise(r=>child.once('exit',()=>r()));child.stdin.end();return done;}};
};
