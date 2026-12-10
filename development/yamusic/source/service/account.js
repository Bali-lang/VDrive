'use strict';
const path=require('path'),crypto=require('crypto'),U=require('./util');
class Account {
    constructor(options){
        this.o=options;this.file=path.join(options.stateDir,'account.json');this.saved=U.read(this.file,null);
        this.serial=0;this.pending=null;this.refreshing=null;this.closed=false;
        this.device=U.read(path.join(options.stateDir,'device.json'),null)||crypto.randomBytes(16).toString('hex');
        U.write(path.join(options.stateDir,'device.json'),this.device,0o600);
    }
    emit(value){this.o.emit(Object.assign({ev:'auth'},value));}
    snapshot(){return this.saved?{connected:true,name:this.saved.name,uid:this.saved.uid,plus:this.saved.plus}:{connected:false};}
    active(p){return !this.closed && this.pending===p && p.serial===this.serial && Date.now()<p.expires;}
    state(){
        if(this.saved)return {state:'signed_in',name:this.saved.name};
        const p=this.pending;
        if(p && Date.now()>=p.expires){this.pending=null;this.serial++;return {state:'expired'};}
        return p?{state:p.starting?'starting':'waiting',url:p.url,code:p.code,expires_at:p.expires}:{state:'signed_out'};
    }
    async start(){
        this.cancel(false);const p={serial:++this.serial,expires:Date.now()+35000,starting:true,next:Infinity};this.pending=p;this.emit(this.state());
        try{
            const value=await this.o.call('auth_start',{device:this.device},'account');
            if(!this.active(p))return;
            Object.assign(p,value,{starting:false,expires:Date.now()+value.expires_in*1000,next:Date.now()+value.interval*1000});
            this.emit(this.state());
        }catch(e){if(this.pending===p){this.pending=null;this.emit({state:'error',error:e.message});}}
    }
    async poll(){
        const p=this.pending;
        if(!p){this.emit(this.state());return;}
        if(!this.active(p)){this.state();this.emit({state:'expired'});return;}
        if(p.polling || Date.now()<p.next || p.starting)return;
        p.next=Date.now()+p.interval*1000;
        p.polling=(async()=>{
            try{
                if(!p.candidate){
                    const value=await this.o.call('auth_poll',{device_code:p.device_code},'account');
                    if(!this.active(p))return;
                    if(value.state==='slow_down'){p.interval+=5;p.next=Date.now()+p.interval*1000;return;}
                    if(value.state==='waiting')return;
                    if(value.state!=='signed_in'){this.pending=null;this.emit({state:value.state,error:value.state==='denied'?'Вход отклонён на телефоне.':''});return;}
                    p.candidate=value.credentials;
                }
                const profile=await this.o.call('profile',{credentials:p.candidate},'account');
                if(!this.active(p))return;
                this.saved=Object.assign({},p.candidate,profile);U.write(this.file,this.saved,0o600);
                this.pending=null;this.o.emit(Object.assign({ev:'account'},this.snapshot()));this.emit(this.state());
            }catch(e){
                if(!this.active(p))return;
                if(e.code==='AUTH_INVALID' || e.code==='FORBIDDEN'){this.pending=null;this.emit({state:'error',error:e.message});}
                else this.emit(Object.assign(this.state(),{error:e.message}));
            }
        })();
        try{await p.polling;}finally{p.polling=null;}
    }
    async credentials(){
        if(!this.saved)throw U.error('Войдите в Яндекс, чтобы включить музыку.','AUTH_REQUIRED');
        if(this.saved.refresh_token && this.saved.expires_at<Date.now()+60000){
            if(!this.refreshing){
                const serial=this.serial, old=this.saved;
                this.refreshing=this.o.call('auth_refresh',{credentials:old},'account').then(value=>{
                    if(this.serial!==serial || this.saved!==old)throw U.error('Вход отменён.','CANCELLED');
                    this.saved=Object.assign({},old,value,{refresh_token:value.refresh_token||old.refresh_token});U.write(this.file,this.saved,0o600);
                });
            }
            const request=this.refreshing;
            try{await request;}finally{if(this.refreshing===request)this.refreshing=null;}
        }
        return this.saved;
    }
    cancel(emit){this.serial++;this.pending=null;this.refreshing=null;this.o.cancel('account');if(emit!==false)this.emit(this.state());}
    logout(){this.cancel(false);this.saved=null;U.remove(this.file);this.o.emit({ev:'account',connected:false});this.emit({state:'signed_out'});}
    close(){this.closed=true;this.cancel(false);}
}
module.exports={Account:Account};
