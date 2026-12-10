'use strict';
// Archive only: use the official Store's packComponent with the existing
// component manifest, without loading or running any installer or service.
const fs=require('fs'),path=require('path');
const store=path.resolve(process.argv[2]),out=path.resolve(process.argv[3]),root=path.resolve(__dirname,'..'),dir=path.join(root,'service');
const pack=require(path.join(store,'native/mgu-updater/js/sources')).packComponent;
async function main(){
    const manifest=JSON.parse(fs.readFileSync(path.join(dir,'component.json'),'utf8')),files=[];
    manifest.files=manifest.files.map(f=>{files.push({name:f.path,data:fs.readFileSync(path.resolve(dir,f.from||f.path)),mode:parseInt(f.mode,8)});return {path:f.path,mode:f.mode};});
    manifest.units=(manifest.units||[]).map(u=>{files.push({name:u.name,data:fs.readFileSync(path.resolve(dir,u.from||u.name)),mode:0o644});const v=Object.assign({},u);delete v.from;return v;});
    if(manifest.dropins)manifest.dropins=manifest.dropins.map(d=>{files.push({name:d.name,data:fs.readFileSync(path.resolve(dir,d.from||d.name)),mode:0o644});return {unit:d.unit,name:d.name};});
    files.push({name:'component.json',data:Buffer.from(JSON.stringify(manifest)),mode:0o644});
    const bytes=await pack({id:manifest.id,version:manifest.version,kind:'tool',path:'service'},files),file=path.join(out,manifest.id+'@'+manifest.version+'.tgz');
    fs.writeFileSync(file,bytes);console.log('Packed '+path.basename(file)+' with pinned official Store packComponent (no install)');
}
main().catch(e=>{console.error(e.stack);process.exitCode=1;});
