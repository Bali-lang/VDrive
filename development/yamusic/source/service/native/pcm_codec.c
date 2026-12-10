/* SPDX-License-Identifier: GPL-3.0-or-later
 * Streaming MP3/FLAC -> gapless 48k stereo PCM. Bounded growing-file IO.
 * minimp3: CC0; dr_flac: MIT; libsamplerate: BSD-2-Clause.
 */
#define _FILE_OFFSET_BITS 64
#define MINIMP3_IMPLEMENTATION
#define MINIMP3_ONLY_MP3
#define MINIMP3_IO_SIZE (32*1024)
#include "../vendor/minimp3/minimp3_ex.h"
#include "../vendor/libsamplerate/samplerate.h"
#define DR_FLAC_IMPLEMENTATION
#define DR_FLAC_NO_STDIO
#define DR_FLAC_NO_OGG
#include "../vendor/dr_flac/dr_flac.h"
#include <unistd.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define YM_RATE 48000
#define YM_FRAMES 4096
#define YM_LIMIT (256*1024*1024)
typedef struct {
    mp3dec_ex_t mp3;
    mp3dec_io_t io;
    drflac *flac;
    int rate, channels, format_error;
    uint64_t source_frames, decoded_frames;
    int fd, started, eof, failed;
    volatile sig_atomic_t cancelled;
    uint64_t offset, output_position;
    char *path, *complete, *error;
    SRC_STATE *src;
    float input[YM_FRAMES*2];
    int input_count, input_used;
} YMDecoder;

static int exists(const char *path) { return path && path[0] && access(path,F_OK)==0; }
static size_t ym_input(void *out,size_t wanted,void *opaque) {
    YMDecoder *d=opaque;
    size_t at=0;
    if(wanted>YM_LIMIT || d->offset>YM_LIMIT){d->failed=1;return 0;}
    while(at<wanted && !d->cancelled){
        ssize_t got=pread(d->fd,(char*)out+at,wanted-at,(off_t)d->offset);
        if(got>0){at+=(size_t)got;d->offset+=(uint64_t)got;continue;}
        if(got<0 && errno==EINTR)continue;
        if(got<0){d->failed=1;break;}
        if(exists(d->error)){d->failed=1;break;}
        if(!d->complete[0] || exists(d->complete))break;
        usleep(5000);
    }
    return at;
}
static int ym_reposition(uint64_t offset,void *opaque) {
    YMDecoder *d=opaque;
    if(offset>YM_LIMIT || d->cancelled)return -1;
    d->offset=offset;return 0;
}
static size_t ym_flac_read(void *opaque,void *out,size_t wanted) { return ym_input(out,wanted,opaque); }
static drflac_bool32 ym_flac_seek(void *opaque,int offset,drflac_seek_origin origin) {
    YMDecoder *d=opaque;
    int64_t target=origin==DRFLAC_SEEK_SET?(int64_t)offset:origin==DRFLAC_SEEK_CUR?(int64_t)d->offset+offset:-1;
    return target>=0 && ym_reposition((uint64_t)target,d)==0;
}
static drflac_bool32 ym_flac_tell(void *opaque,drflac_int64 *cursor) {
    if(!opaque || !cursor)return DRFLAC_FALSE;
    *cursor=(drflac_int64)((YMDecoder*)opaque)->offset;return DRFLAC_TRUE;
}
void *ym_create(const char *path,const char *complete,const char *error) {
    if(!path || strlen(path)>4095)return NULL;
    YMDecoder *d=calloc(1,sizeof(*d));if(!d)return NULL;
    d->fd=-1;d->path=strdup(path);d->complete=strdup(complete?complete:"");d->error=strdup(error?error:"");
    if(!d->path || !d->complete || !d->error){free(d->path);free(d->complete);free(d->error);free(d);return NULL;}
    d->io.read=ym_input;d->io.read_data=d;d->io.seek=ym_reposition;d->io.seek_data=d;
    return d;
}
void ym_cancel(void *opaque) { if(opaque)((YMDecoder*)opaque)->cancelled=1; }
int ym_start(void *opaque) {
    YMDecoder *d=opaque;struct stat st;
    if(!d)return -1;
    if(d->cancelled)return -3;
    d->fd=open(d->path,O_RDONLY|O_NOFOLLOW|O_NONBLOCK);
    if(d->fd<0 || fstat(d->fd,&st) || !S_ISREG(st.st_mode) || st.st_size>YM_LIMIT)return -1;
    unsigned char marker[4];
    if(ym_input(marker,4,d)!=4)return d->cancelled?-3:-1;
    d->offset=0;
    if(!memcmp(marker,"fLaC",4)){
        d->flac=drflac_open(ym_flac_read,ym_flac_seek,ym_flac_tell,d,NULL);
        if(d->cancelled)return -3;
        if(!d->flac || d->flac->sampleRate<8000 || d->flac->sampleRate>192000 || d->flac->channels<1 || d->flac->channels>2)return -1;
        d->rate=d->flac->sampleRate;d->channels=d->flac->channels;d->source_frames=d->flac->totalPCMFrameCount;
    }else{
        if(st.st_size>64*1024*1024)return -1;
        int ret=mp3dec_ex_open_cb(&d->mp3,&d->io,MP3D_DO_NOT_SCAN|MP3D_SEEK_TO_SAMPLE);
        if(d->cancelled)return -3;
        if(ret || d->mp3.info.hz<8000 || d->mp3.info.hz>48000 || d->mp3.info.channels<1 || d->mp3.info.channels>2)return -1;
        d->rate=d->mp3.info.hz;d->channels=d->mp3.info.channels;d->source_frames=d->mp3.samples/d->channels;
    }
    if(d->source_frames>(uint64_t)d->rate*86400)return -1;
    if(d->rate!=YM_RATE){
        int error=0;d->src=src_new(SRC_SINC_FASTEST,2,&error);if(!d->src || error)return -1;
    }
    d->started=1;return 0;
}
uint64_t ym_total(void *opaque) {
    YMDecoder *d=opaque;
    if(!d || !d->started)return 0;
    if(d->source_frames)return d->source_frames*YM_RATE/d->rate;
    return d->eof?d->output_position:0;
}
int ym_read(void *opaque,int16_t *output,int requested);
int ym_seek(void *opaque,uint64_t frame) {
    YMDecoder *d=opaque;if(!d || !d->started || d->output_position>frame)return -1;
    /* Each seek has its own decoder. Skip decoded output up to the requested
     * sample, not an index scan of the undownloaded tail. This also retains the
     * exact resampler phase and gapless trimming used by uninterrupted play. */
    int16_t scratch[8192*2];
    while(d->output_position<frame){
        uint64_t left=frame-d->output_position;
        int got=ym_read(d,scratch,left>8192?8192:(int)left);
        if(got<0)return got;if(!got)return -1;
    }
    return d->cancelled?-3:0;
}
/* A negative result distinguishes cancellation or a failed download from EOF. */
int ym_read(void *opaque,int16_t *output,int requested) {
    YMDecoder *d=opaque;
    if(!d || !d->started || !output || requested<1 || requested>32768)return -1;
    if(d->cancelled)return -3;
    uint64_t total=d->source_frames?d->source_frames*YM_RATE/d->rate:0;
    if(d->format_error && d->input_used==d->input_count)return -1;
    if(total && d->output_position>=total)return 0;
    if(total && (uint64_t)requested>total-d->output_position)requested=(int)(total-d->output_position);
    mp3d_sample_t pcm[YM_FRAMES*2];
    int written=0;
    while(written<requested && !d->cancelled){
        if(d->input_used==d->input_count && !d->eof){
            int frames;
            if(d->flac){
                frames=(int)drflac_read_pcm_frames_f32(d->flac,YM_FRAMES,d->input);
                d->decoded_frames+=(uint64_t)frames;
                if(d->channels==1)for(int i=frames-1;i>=0;i--)d->input[2*i]=d->input[2*i+1]=d->input[i];
                if(frames<YM_FRAMES && d->source_frames && d->decoded_frames!=d->source_frames)d->format_error=1;
            }else{
                size_t samples=mp3dec_ex_read(&d->mp3,pcm,YM_FRAMES*d->channels);
                frames=(int)(samples/d->channels);
                if(d->channels==2)src_short_to_float_array(pcm,d->input,frames*2);
                else for(int i=0;i<frames;i++)d->input[2*i]=d->input[2*i+1]=(float)pcm[i]/32768.0f;
            }
            if(d->cancelled)return -3;
            d->input_used=0;d->input_count=frames;
            if(frames<YM_FRAMES)d->eof=1;
        }
        if(!d->src){
            int count=d->input_count-d->input_used;
            if(count>requested-written)count=requested-written;
            if(!count)break;
            src_float_to_short_array(d->input+d->input_used*2,output+written*2,count*2);
            d->input_used+=count;written+=count;
        }else{
            float resampled[32768*2];
            SRC_DATA data={0};data.data_in=d->input+d->input_used*2;data.input_frames=d->input_count-d->input_used;
            data.data_out=resampled;data.output_frames=requested-written;data.src_ratio=(double)YM_RATE/d->rate;data.end_of_input=d->eof;
            int error=src_process(d->src,&data);if(error)return -1;
            d->input_used+=(int)data.input_frames_used;
            src_float_to_short_array(resampled,output+written*2,(int)data.output_frames_gen*2);
            written+=(int)data.output_frames_gen;
            if(!data.input_frames_used && !data.output_frames_gen){if(d->eof)break;else if(d->input_used<d->input_count)return -1;}
        }
    }
    if(d->cancelled)return -3;
    d->output_position+=(uint64_t)written;
    if(!written && d->failed)return -2;
    if(!written && (d->format_error || (!d->flac && d->mp3.last_error)))return -1;
    return written;
}
void ym_close(void *opaque) {
    YMDecoder *d=opaque;if(!d)return;
    mp3dec_ex_close(&d->mp3);if(d->flac)drflac_close(d->flac);if(d->src)src_delete(d->src);if(d->fd>=0)close(d->fd);
    free(d->path);free(d->complete);free(d->error);free(d);
}
