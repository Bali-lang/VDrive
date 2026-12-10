"""Bounded incremental native-FLAC metadata reader; audio is decoded by dr_flac."""
MAX_HEADER = 16 * 1024 * 1024


class FLACError(ValueError):
    pass


class Meter:
    def __init__(self):
        self.data = bytearray()
        self.stage = 'marker'
        self.remaining = 0
        self.last = False
        self.blocks = 0
        self.header_bytes = self.payload_bytes = 0
        self.info = {}
        self.finished = self.final = False

    def stream_info(self, raw):
        packed = int.from_bytes(raw[10:18], 'big')
        rate, channels, bits = packed >> 44, ((packed >> 41) & 7) + 1, ((packed >> 36) & 31) + 1
        samples = packed & ((1 << 36) - 1)
        small, large = int.from_bytes(raw[:2], 'big'), int.from_bytes(raw[2:4], 'big')
        if not (8000 <= rate <= 192000 and channels in (1, 2) and 8 <= bits <= 32
                and 16 <= small <= large <= 65535 and samples <= rate * 86400):
            raise FLACError('Неподдерживаемые параметры FLAC.')
        self.info = {'sampleRate': rate, 'channels': channels, 'bitsPerSample': bits,
                     'totalSamples': samples, 'durationMs': samples * 1000 // rate,
                     'minBlockSize': small, 'maxFrameBytes': int.from_bytes(raw[7:10], 'big')}

    def feed(self, chunk, final=False):
        self.data.extend(chunk)
        while not self.finished:
            if self.stage == 'marker':
                if len(self.data) < 4:
                    break
                if self.data[:4] != b'fLaC':
                    raise FLACError('Яндекс вернул файл без FLAC-аудио.')
                del self.data[:4]
                self.header_bytes = 4
                self.stage = 'block'
            elif self.stage == 'block':
                if len(self.data) < 4:
                    break
                kind, self.last = self.data[0] & 127, bool(self.data[0] & 128)
                self.remaining = int.from_bytes(self.data[1:4], 'big')
                if kind == 127 or (not self.blocks and (kind != 0 or self.remaining != 34)) or (self.blocks and kind == 0):
                    raise FLACError('Повреждённые метаданные FLAC.')
                if self.header_bytes + 4 + self.remaining > MAX_HEADER:
                    raise FLACError('Слишком большой заголовок FLAC.')
                del self.data[:4]
                self.header_bytes += 4
                self.blocks += 1
                self.stage = 'info' if kind == 0 else 'skip'
            elif self.stage == 'info':
                if len(self.data) < 34:
                    break
                self.stream_info(self.data[:34])
                del self.data[:34]
                self.header_bytes += 34
                self.remaining = 0
                self.stage = 'block'
                if self.last:
                    self.finished = True
            else:
                count = min(self.remaining, len(self.data))
                del self.data[:count]
                self.header_bytes += count
                self.remaining -= count
                if self.remaining:
                    break
                self.stage = 'block'
                if self.last:
                    self.finished = True
        if self.finished:
            self.payload_bytes += len(self.data)
            self.data.clear()
        if final:
            if not self.finished or not self.info or self.payload_bytes < 8:
                raise FLACError('FLAC загрузился не полностью.')
            self.final = True

    @property
    def frames(self):
        return int(self.finished and self.payload_bytes >= 8)

    @property
    def ms(self):
        if self.final:
            return self.info['durationMs']
        # This lower bound only schedules network prefetch. Playback clocks and
        # buffering always come from actual decoded PCM, never byte estimates.
        maximum = self.info.get('maxFrameBytes', 0)
        frames = max(0, self.payload_bytes // maximum - 1) if maximum else 0
        samples = frames * self.info.get('minBlockSize', 0)
        return min(samples, self.info.get('totalSamples', 0)) * 1000 // self.info.get('sampleRate', 1)


def inspect(path):
    meter = Meter()
    with open(path, 'rb') as stream:
        while not meter.finished:
            part = stream.read(16384)
            if not part:
                meter.feed(b'', final=True)
                break
            meter.feed(part)
    return meter.info


def validate(path):
    """Decode a completed offline copy in bounded blocks, including CRC/EOF checks."""
    from flac_file import validate as validate_file
    info = inspect(path)
    info.update(validate_file(path))
    return info
