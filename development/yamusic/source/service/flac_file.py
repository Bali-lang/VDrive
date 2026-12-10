"""Prepare native WAV files from FLAC without resampling or dropping sample bits."""
import ctypes
import math
import os
from pathlib import Path
import stat
import wave

from flac import FLACError

MAX_OUTPUT = 512 * 1048576
RESERVE = 128 * 1048576
BLOCK = 32768
_library = None


class Info(ctypes.Structure):
    _fields_ = [('rate', ctypes.c_uint32), ('channels', ctypes.c_uint32),
                ('bits', ctypes.c_uint32), ('frames', ctypes.c_uint64)]


def library():
    global _library
    if _library is None:
        lib = ctypes.CDLL(str(Path(__file__).resolve().parent / 'vendor/libymflacfile.so'))
        lib.ymff_abi.restype = ctypes.c_int
        if lib.ymff_abi() != 1:
            raise FLACError('Несовместимый декодер FLAC-файлов.')
        lib.ymff_open.argtypes = [ctypes.c_char_p, ctypes.POINTER(Info)]
        lib.ymff_open.restype = ctypes.c_void_p
        lib.ymff_read.argtypes = [ctypes.c_void_p, ctypes.c_uint64, ctypes.c_void_p]
        lib.ymff_read.restype = ctypes.c_uint64
        lib.ymff_seek.argtypes = [ctypes.c_void_p, ctypes.c_uint64]
        lib.ymff_seek.restype = ctypes.c_int
        lib.ymff_close.argtypes = [ctypes.c_void_p]
        _library = lib
    return _library


class Decoder:
    def __init__(self, source):
        self.fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        self.handle = None
        try:
            st = os.fstat(self.fd)
            if not stat.S_ISREG(st.st_mode) or not 0 < st.st_size <= 256 * 1048576:
                raise FLACError('Недопустимый FLAC-файл.')
            self.info = Info()
            self.lib = library()
            self.handle = self.lib.ymff_open(os.fsencode('/proc/self/fd/' + str(self.fd)), ctypes.byref(self.info))
            if not self.handle:
                raise FLACError('Не удалось открыть FLAC-аудио.')
            self.width = (self.info.bits + 7) // 8
            self.buffer = ctypes.create_string_buffer(BLOCK * self.info.channels * self.width)
        except Exception:
            self.close()
            raise

    def read(self, frames=BLOCK):
        count = self.lib.ymff_read(self.handle, min(BLOCK, frames), self.buffer)
        return self.buffer.raw[:count * self.info.channels * self.width]

    def seek(self, frame):
        if not frame:
            return
        if self.info.frames:
            if frame >= self.info.frames or not self.lib.ymff_seek(self.handle, frame):
                raise FLACError('Не удалось перемотать FLAC.')
        else:
            left = frame
            while left:
                data = self.read(min(BLOCK, left))
                if not data:
                    raise FLACError('Позиция находится за концом FLAC.')
                left -= len(data) // (self.width * self.info.channels)

    def close(self):
        if self.handle:
            self.lib.ymff_close(self.handle)
            self.handle = None
        if self.fd is not None:
            os.close(self.fd)
            self.fd = None

    def __enter__(self):
        return self

    def __exit__(self, *unused):
        self.close()


def validate(source):
    with Decoder(source) as decoder:
        frames = 0
        while True:
            data = decoder.read()
            if not data:
                break
            frames += len(data) // (decoder.width * decoder.info.channels)
            if frames > decoder.info.rate * 86400:
                raise FLACError('Слишком длинный FLAC.')
        if not frames or decoder.info.frames and frames != decoder.info.frames:
            raise FLACError('FLAC загрузился не полностью.')
        return dict(sampleRate=decoder.info.rate, channels=decoder.info.channels,
                    bitsPerSample=decoder.info.bits, totalSamples=frames,
                    durationMs=frames * 1000 // decoder.info.rate)


def prepare(source, destination, ms=0, max_output_bytes=MAX_OUTPUT):
    if isinstance(ms, bool) or not isinstance(ms, (int, float)) or not math.isfinite(ms) or not 0 <= ms < 86400000:
        raise FLACError('Недопустимая позиция FLAC.')
    part = destination + '.part'
    created = False
    try:
        with Decoder(source) as decoder:
            info = decoder.info
            offset = int(ms * info.rate // 1000)
            frame_bytes = decoder.width * info.channels
            expected = max(0, info.frames - offset) * frame_bytes
            limit = min(MAX_OUTPUT, max_output_bytes)
            folder = os.path.dirname(destination) or '.'
            space = os.statvfs(folder)
            if expected + 44 > limit:
                raise FLACError('Для этого lossless-трека нужен WAV больше лимита 512 МиБ.')
            if space.f_bavail * space.f_frsize < expected + RESERVE + 44:
                raise FLACError('Недостаточно места для lossless-воспроизведения.')
            if os.path.lexists(destination):
                raise FLACError('Файл воспроизведения уже существует.')
            decoder.seek(offset)
            fd = os.open(part, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
            created = True
            frames = 0
            with os.fdopen(fd, 'wb') as output:
                with wave.open(output, 'wb') as wav:
                    wav.setnchannels(info.channels)
                    wav.setsampwidth(decoder.width)
                    wav.setframerate(info.rate)
                    while True:
                        data = decoder.read()
                        if not data:
                            break
                        frames += len(data) // frame_bytes
                        if frames * frame_bytes + 44 > limit:
                            raise FLACError('Lossless-файл превышает лимит 512 МиБ.')
                        space = os.statvfs(folder)
                        if space.f_bavail * space.f_frsize < len(data) + RESERVE:
                            raise FLACError('Недостаточно места для lossless-воспроизведения.')
                        wav.writeframesraw(data)
            if not frames or info.frames and frames + offset != info.frames:
                raise FLACError('FLAC загрузился не полностью.')
            # link is atomic and refuses an existing target; neither a stale
            # generation nor a symlink can be overwritten by this worker.
            os.link(part, destination, follow_symlinks=False)
            return dict(path=destination, nativeFormat='wav', sourceCodec='flac',
                        sampleRate=info.rate, bitsPerSample=info.bits, channels=info.channels,
                        frameMs=1000 / info.rate, targetMs=ms, offsetMs=offset * 1000 / info.rate,
                        durationMs=frames * 1000 / info.rate, totalMs=(frames + offset) * 1000 / info.rate,
                        prerollMs=0, sourceFrames=frames+offset, offsetFrames=offset)
    finally:
        if created:
            try:
                os.unlink(part)
            except FileNotFoundError:
                pass
