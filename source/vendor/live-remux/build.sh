#!/bin/sh
# Requires Zig 0.13.0 and GNU Make. Run in a clean build directory outside the source tree.
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
tar xzf "$here/ffmpeg-n6.1.2.tar.gz"
cd FFmpeg-b1a4534186ca51b0457579fc05a5739eb2cc45cd
./configure --cc='zig cc -target x86_64-linux-musl -mcpu=x86_64 -Wno-error=implicit-function-declaration' \
  --ar='zig ar' --ranlib='zig ranlib' --target-os=linux --arch=x86_64 --enable-cross-compile \
  --disable-autodetect --disable-everything --disable-x86asm --disable-asm --disable-debug --disable-doc \
  --disable-network --disable-avdevice --disable-swscale --disable-swresample --disable-postproc \
  --disable-ffprobe --disable-ffplay --disable-stripping --enable-ffmpeg --enable-decoder=aac,h264 \
  --enable-demuxer=mpegts --enable-parser=aac,h264 --enable-bsf=aac_adtstoasc,extract_extradata \
  --enable-muxer=mp4,ipod --enable-protocol=file,pipe --extra-ldflags='-static -s' --extra-cflags=-Os
make -j4 ffmpeg
cp ffmpeg ../live-remux
