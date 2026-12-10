'use strict';
// One bounded image decoder, with current artwork ahead of queued preloads.
const U=require('./util');
class ImageQueue{
    constructor(){this.pending=[];this.active=false;this.closed=false;}
    run(task,owner){
        if(this.closed)return Promise.reject(U.error('Приложение закрыто.','CANCELLED'));
        return new Promise((resolve,reject)=>{this.pending.push({task,owner,resolve,reject});this.pump();});
    }
    pump(){
        if(this.active || this.closed || !this.pending.length)return;
        let index=0;this.pending.forEach((job,i)=>{if(job.owner.priority>this.pending[index].owner.priority)index=i;});
        const job=this.pending.splice(index,1)[0];this.active=true;
        Promise.resolve().then(job.task).then(job.resolve,job.reject).then(()=>{this.active=false;this.pump();});
    }
    close(){this.closed=true;this.pending.splice(0).forEach(job=>job.reject(U.error('Приложение закрыто.','CANCELLED')));}
}
module.exports={ImageQueue};
