/* SPDX-License-Identifier: GPL-3.0-or-later
 * File-only lossless FLAC decoder. No resampler, audio device or playback loop.
 * dr_flac is MIT licensed; its source and license accompany this library. */
#include <stdint.h>
#include <stddef.h>
#define DR_FLAC_IMPLEMENTATION
#define DR_FLAC_NO_OGG
#include "../vendor/dr_flac/dr_flac.h"

typedef struct {
    uint32_t rate, channels, bits;
    uint64_t frames;
} ymff_info;

int ymff_abi(void) { return 1; }
void* ymff_open(const char* path, ymff_info* info) {
    drflac* f = drflac_open_file(path, NULL);
    if (!f) return NULL;
    if (f->channels < 1 || f->channels > 2 || f->sampleRate < 8000 || f->sampleRate > 192000 ||
        f->bitsPerSample < 8 || f->bitsPerSample > 32 || f->totalPCMFrameCount > (uint64_t)f->sampleRate * 86400) {
        drflac_close(f); return NULL;
    }
    info->rate=f->sampleRate; info->channels=f->channels; info->bits=f->bitsPerSample;
    info->frames=f->totalPCMFrameCount;
    return f;
}
int ymff_seek(void* handle, uint64_t frame) {
    return drflac_seek_to_pcm_frame((drflac*)handle, frame) ? 1 : 0;
}
uint64_t ymff_read(void* handle, uint64_t frames, unsigned char* output) {
    drflac* f=(drflac*)handle;
    int32_t samples[4096*2];
    uint64_t done=0;
    unsigned width=(f->bitsPerSample+7)/8;
    if (frames>131072) return 0;
    while (done<frames) {
        uint64_t count=frames-done;
        if (count>4096) count=4096;
        count=drflac_read_pcm_frames_s32(f,count,samples);
        if (!count) break;
        for (uint64_t i=0;i<count*f->channels;i++) {
            uint32_t value=(uint32_t)samples[i];
            if (width<4) value >>= 32-width*8;
            if (width==1) value ^= 0x80; /* WAV 8-bit is unsigned. */
            for (unsigned b=0;b<width;b++) output[(done*f->channels+i)*width+b]=(unsigned char)(value>>(8*b));
        }
        done+=count;
    }
    return done;
}
void ymff_close(void* handle) { if (handle) drflac_close((drflac*)handle); }
