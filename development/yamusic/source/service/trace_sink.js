'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
const fs=require('fs'),path=require('path');
const call=(name,...args)=>new Promise((resolve,reject)=>fs[name](...args,(error,value)=>error?reject(error):resolve(value)));
function create(directory,options){
    const max=options&&options.maxBytes||256*1024,file=path.join(directory,'playback-diag.jsonl');
    return async function write(text){
        const data=Buffer.from(text+'\n');if(data.length>32*1024)return;
        let stat;
        try{stat=await call('lstat',file);}catch(error){if(error.code!=='ENOENT')throw error;}
        if(stat&&!stat.isFile())throw new Error('Diagnostic target is not a regular file');
        if(stat&&stat.size+data.length>max){
            for(let i=1;i>=0;i--){try{await call('rename',file+(i?'.'+i:''),file+'.'+(i+1));}catch(error){if(error.code!=='ENOENT')throw error;}}
        }
        const flags=fs.constants.O_APPEND|fs.constants.O_CREAT|fs.constants.O_WRONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK;
        const fd=await call('open',file,flags,0o600);
        try{
            const s=await call('fstat',fd);if(!s.isFile())throw new Error('Diagnostic target is not a regular file');
            await call('fchmod',fd,0o600);
            let at=0;while(at<data.length){const n=await call('write',fd,data,at,data.length-at,null);if(!n)throw new Error('Diagnostic write stopped');at+=n;}
        }finally{await call('close',fd);}
    };
}
module.exports={create};
