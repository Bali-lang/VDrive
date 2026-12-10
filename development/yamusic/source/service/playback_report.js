'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// Read-only collection; no AudioManager/MediaPlayer operations or account files.
const fs=require('fs'),path=require('path'),T=require('./trace');
function tail(file,limit){
    let fd;
    try{
        fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
        const st=fs.fstatSync(fd);if(!st.isFile())return '';
        const n=st.size?Math.min(st.size,limit):limit,buffer=Buffer.alloc(n);let done=0;
        while(done<n){const read=fs.readSync(fd,buffer,done,n-done,st.size?st.size-n+done:null);if(!read)break;done+=read;}
        let text=buffer.slice(0,done).toString('utf8');if(st.size>limit)text=text.slice(text.indexOf('\n')+1);return text;
    }catch(ignore){return '';}finally{if(fd!==undefined)fs.closeSync(fd);}
}
function version(file){try{const v=JSON.parse(tail(file,65536));return /^[0-9]+\.[0-9]+\.[0-9]+$/.test(v.version||'')?v.version:'unknown';}catch(ignore){return 'unknown';}}
function collect(options){
    options=options||{};
    const root=options.root||'/var/opt/maga-yamusic-d',oap=options.oapRoot||'/var/opt/public/oap';
    const packets={gui:{rows:[],bytes:0},service:{rows:[],bytes:0}};
    function read(file,gui){
        tail(file,256*1024).split('\n').slice(-512).forEach(line=>{
            if(gui){const at=line.indexOf('YAD_DIAG ');if(at<0)return;line=line.slice(at+9);}
            if(line.length>32768)return;
            try{
                const packet=T.sanitizePacket(JSON.parse(line));if(!packet||!packet.events.length||packet.component!==(gui?'gui':'service'))return;
                const bucket=packets[packet.component],n=Buffer.byteLength(JSON.stringify(packet));bucket.rows.push({packet,n});bucket.bytes+=n;
                while(bucket.bytes>256*1024||bucket.rows.length>256)bucket.bytes-=bucket.rows.shift().n;
            }catch(ignore){}
        });
    }
    [2,1,0].forEach(n=>read(path.join(root,'state/playback-diag.jsonl'+(n?'.'+n:'')),false));
    const apps=[];
    try{fs.readdirSync(oap).filter(n=>/^oap_[0-9]+$/.test(n)).slice(0,64).forEach(name=>{
        const dir=path.join(oap,name);let meta;
        try{meta=JSON.parse(tail(path.join(dir,'source/package.json'),65536));}catch(ignore){return;}
        if(meta.name!=='maga_yamusic')return;
        apps.push({version:version(path.join(dir,'source/package.json'))});
        [1,0].forEach(n=>read(path.join(dir,'data/maga_yamusic.log'+(n?'.'+n:'')),true));
    });}catch(ignore){}
    const memory={};
    const info=tail(path.join(options.procRoot||'/proc','meminfo'),16384);
    for(const key of ['MemTotal','MemFree','MemAvailable']){const m=new RegExp('^'+key+':\\s+(\\d+) kB','m').exec(info);if(m)memory[key+'KB']=Number(m[1]);}
    const base=options.cgroupBase||'/sys/fs/cgroup/memory';
    const cgroups=options.cgroupRoot?[options.cgroupRoot]:[path.join(base,'oap.slice/nodejs.slice'),path.join(base,'nodejs.slice')];
    for(const cgroup of cgroups){
        let found=false;
        for(const file of ['memory.usage_in_bytes','memory.limit_in_bytes','memory.failcnt']){
            const v=tail(path.join(cgroup,file),100).trim();if(/^[0-9]{1,18}$/.test(v)){memory[file]=Number(v);found=true;}
        }
        if(found)break;
    }
    let serviceVersion=version(path.join(root,'current/component.json'));
    if(serviceVersion==='unknown'){
        const found=/\bconst VERSION=['"]([0-9]+\.[0-9]+\.[0-9]+)['"]/.exec(tail(path.join(root,'current/daemon.js'),65536));
        if(found)serviceVersion=found[1];
    }
    return {schema:1,date:new Date().toISOString(),readOnly:true,serviceVersion,
        apps,memory,diagnostics:packets.service.rows.concat(packets.gui.rows).map(v=>v.packet),note:'Structured recent events only; missing logs do not establish a crash cause.'};
}
module.exports={collect,tail};
if(require.main===module){
    const file=process.argv[2]||'/tmp/yadrive-playback-report.json';
    try{
        const report=JSON.stringify(collect(),null,2)+'\n';
        const fd=fs.openSync(file,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK,0o600);
        try{if(!fs.fstatSync(fd).isFile())throw Error('Report target must be a regular file');fs.fchmodSync(fd,0o600);fs.writeFileSync(fd,report);}finally{fs.closeSync(fd);}
        console.log('Готово: '+file);
    }catch(error){console.error('Не удалось собрать отчёт: '+String(error.code||'ERROR'));process.exitCode=1;}
}
