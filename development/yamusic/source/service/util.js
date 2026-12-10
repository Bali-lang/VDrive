'use strict';
const fs=require('fs'),path=require('path');
function mkdir(dir,mode){if(!fs.existsSync(dir)){mkdir(path.dirname(dir),0o755);fs.mkdirSync(dir,mode||0o755);}}
function read(file,fallback){try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch(e){return fallback;}}
function write(file,data,mode){fs.writeFileSync(file+'.tmp',JSON.stringify(data)+'\n',{mode:mode||0o600});fs.chmodSync(file+'.tmp',mode||0o600);fs.renameSync(file+'.tmp',file);}
function remove(file){let s;try{s=fs.lstatSync(file);}catch(e){if(e.code==='ENOENT')return;throw e;}if(s.isDirectory()){fs.readdirSync(file).forEach(n=>remove(path.join(file,n)));fs.rmdirSync(file);}else fs.unlinkSync(file);}
function error(text,code){return Object.assign(new Error(text),{code:code||'ERROR'});}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
module.exports={mkdir:mkdir,read:read,write:write,remove:remove,error:error,sleep:sleep};
