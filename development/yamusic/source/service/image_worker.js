'use strict';
// JPEG/PNG decoding runs under the isolated network UID with bounded memory.
const decode=require('./image_formats').decode;
let text='';
process.stdin.on('data',part=>{text+=part;if(text.length>3*1024*1024)process.exit(1);});
process.stdin.on('end',async()=>{
    try{
        const img=await decode(Buffer.from(text,'base64'));
        const out=Buffer.alloc(240*240*4);
        for(let y=0;y<240;y++)for(let x=0;x<240;x++){
            const sy=Math.min(img.height-1,Math.floor((y+0.5)*img.height/240)),sx=Math.min(img.width-1,Math.floor((x+0.5)*img.width/240));
            const src=(sy*img.width+sx)*4,dst=(y*240+x)*4;
            out[dst]=img.data[src];out[dst+1]=img.data[src+1];out[dst+2]=img.data[src+2];out[dst+3]=255;
        }
        process.stdout.write(out);
    }catch(e){process.stderr.write('image decoder: '+String(e.message||'failed').slice(0,160)+'\n');process.exitCode=1;}
});
