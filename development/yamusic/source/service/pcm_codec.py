"""Bounded streaming MP3/FLAC decoder; C IO waits for growing files."""
import ctypes as C
import os
from pathlib import Path


class CodecError(RuntimeError):
    pass


def library():
    lib = C.CDLL(str(Path(__file__).with_name('vendor') / 'libympcm.so'))
    lib.ym_create.argtypes = [C.c_char_p, C.c_char_p, C.c_char_p]
    lib.ym_create.restype = C.c_void_p
    for name in ['ym_start']:
        getattr(lib, name).argtypes = [C.c_void_p]
        getattr(lib, name).restype = C.c_int
    lib.ym_seek.argtypes = [C.c_void_p, C.c_uint64]
    lib.ym_seek.restype = C.c_int
    lib.ym_read.argtypes = [C.c_void_p, C.POINTER(C.c_int16), C.c_int]
    lib.ym_read.restype = C.c_int
    lib.ym_total.argtypes = [C.c_void_p]
    lib.ym_total.restype = C.c_uint64
    for name in ['ym_cancel', 'ym_close']:
        getattr(lib, name).argtypes = [C.c_void_p]
        getattr(lib, name).restype = None
    return lib


class Decoder:
    def __init__(self, path, complete_path='', error_path='', offset_ms=0):
        self.lib = library()
        self.handle = self.lib.ym_create(os.fsencode(path), os.fsencode(complete_path or ''), os.fsencode(error_path or ''))
        if not self.handle:
            raise CodecError('Не удалось создать аудиодекодер')
        self.offset_ms = max(0, int(offset_ms))
        self.cancelled = False

    def check(self, value):
        if value < 0:
            raise CodecError({-3: 'Декодирование отменено', -2: 'Загрузка аудио прервана'}.get(value, 'Повреждённый или неподдерживаемый MP3/FLAC'))
        return value

    def start(self):
        self.check(self.lib.ym_start(self.handle))
        if self.offset_ms:
            self.check(self.lib.ym_seek(self.handle, self.offset_ms * 48))

    @property
    def total_frames(self):
        return int(self.lib.ym_total(self.handle)) if self.handle else 0

    def read(self, frames):
        frames = max(1, min(32768, int(frames)))
        out = (C.c_int16 * (frames * 2))()
        count = self.check(self.lib.ym_read(self.handle, out, frames))
        return C.string_at(out, count * 4)

    def cancel(self):
        self.cancelled = True
        if self.handle:
            self.lib.ym_cancel(self.handle)

    def close(self):
        if self.handle:
            self.lib.ym_close(self.handle)
            self.handle = None
