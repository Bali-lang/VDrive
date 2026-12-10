# SPDX-License-Identifier: GPL-3.0-or-later
"""PCM queue accounting and host-only integration with the production MP3 decoder."""
import array
import errno
import fcntl
import json
import os
from pathlib import Path
import random
import select
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

SERVICE = Path(__file__).resolve().parents[1] / 'service'
sys.path.insert(0, str(SERVICE))
import pcm_engine as pcm

FFMPEG = os.environ.get('FFMPEG', '/tmp/vkvideo-dev/ffmpeg')


def samples(frames, seed):
    return random.Random(seed).randbytes(frames * pcm.FRAME_BYTES)


class Source:
    """Test input can stop inside start or read, and EOF is separately controlled."""

    def __init__(self, data, available=None, start_blocked=False, total=None):
        self.data = data
        self.available = len(data) // 4 if available is None else available
        self.complete = available is None
        self.start_blocked = start_blocked
        self.total = len(data) // 4 if total is None else total
        self.error = None
        self.condition = threading.Condition()
        self.started = threading.Event()
        self.reading = threading.Event()
        self.closed = threading.Event()
        self.decoder = None

    def publish(self, available, complete=False):
        with self.condition:
            self.available, self.complete = available, complete
            self.condition.notify_all()


class Reader:
    def __init__(self, source, offset):
        self.source = source
        self.pos = offset * 48
        self.total_frames = source.total
        self.owner = threading.get_ident()
        self.cancelled = False
        source.decoder = self

    def start(self):
        with self.source.condition:
            self.source.started.set()
            self.source.condition.wait_for(lambda: self.cancelled or not self.source.start_blocked)

    def read(self, frames):
        src = self.source
        with src.condition:
            src.reading.set()
            src.condition.wait_for(lambda: self.cancelled or src.error or src.complete or
                                   self.pos < src.available)
            if self.cancelled:
                return b''
            if src.error:
                raise src.error
            end = min(src.available, self.pos + frames)
            start, self.pos = self.pos, end
            return src.data[start * 4:end * 4]

    def cancel(self):
        with self.source.condition:
            self.cancelled = True
            self.source.condition.notify_all()

    def close(self):
        self.closer = threading.get_ident()
        self.source.closed.set()


class DelayFixture:
    """Script only the libasound ABI and move the playback cursor explicitly."""

    def __init__(self):
        self.lib = Mock()
        self.lib.snd_pcm_open.side_effect = self.open
        self.lib.snd_pcm_set_params.return_value = 0
        self.lib.snd_pcm_writei.side_effect = self.write
        self.lib.snd_pcm_delay.side_effect = self.delay
        self.lib.snd_pcm_state.return_value = 3
        self.lib.snd_pcm_pause.return_value = 0
        self.lib.snd_pcm_drop.side_effect = self.drop
        self.lib.snd_pcm_prepare.return_value = 0
        self.lib.snd_pcm_recover.return_value = 0
        self.lib.snd_pcm_start.return_value = 0
        self.lib.snd_pcm_close.return_value = 0
        self.pending = bytearray()
        self.output = bytearray()
        self.writes = []
        self.write_results = []
        self.delay_error = 0
        self.capacity = 3072

    @staticmethod
    def open(pointer, device, stream, mode):
        pointer._obj.value = 42
        return 0

    def write(self, handle, data, count):
        limit = self.write_results.pop(0) if self.write_results else count
        if limit < 0:
            return limit
        accepted = min(count, limit, self.capacity - len(self.pending) // 4)
        if not accepted:
            return -errno.EAGAIN
        block = data[:accepted * 4]
        self.pending.extend(block)
        self.writes.append(block)
        return accepted

    def delay(self, handle, pointer):
        pointer._obj.value = len(self.pending) // 4
        rc, self.delay_error = self.delay_error, 0
        return rc

    def drop(self, handle):
        self.pending.clear()
        return 0

    def advance(self, frames=3072):
        length = min(len(self.pending), frames * 4)
        self.output.extend(self.pending[:length])
        del self.pending[:length]


class LedgerTests(unittest.TestCase):
    def setUp(self):
        self.sources = {}
        self.device = DelayFixture()
        with patch.object(pcm.ctypes, 'CDLL', return_value=self.device.lib):
            sink = pcm.AlsaSink('delay-fixture')
        self.events = []
        self.engine = pcm.Engine(sink, self.events.append, self.decoder)
        self.addCleanup(self.engine.close)

    def decoder(self, path, complete, error, offset):
        return Reader(self.sources[path], offset)

    def command(self, op, **fields):
        return self.engine.command(dict(cmd=op, **fields))

    def prepare(self, token, data, offset=0, **options):
        source = Source(data, **options)
        self.sources[token] = source
        self.command('prepare', token=token, path=token, completePath=token + '.done',
                     errorPath=token + '.failed', offsetMs=offset)
        return source

    def until(self, condition, play=False):
        end = time.monotonic() + 3
        while time.monotonic() < end:
            self.engine.tick()
            if condition():
                return
            if play:
                self.device.advance()
            time.sleep(0.0005)
        self.fail('Timed out. Last events: %r' % self.events[-6:])

    def ready(self):
        self.until(lambda: all(job.prepared for job in self.engine.jobs.values()))

    def tracks(self):
        return [event for event in self.events if event['event'] == 'track']

    def test_natural_boundary_in_one_write_and_ack_without_reset(self):
        a, b = samples(803, 1), samples(2900, 2)
        self.prepare('a', a)
        self.prepare('b', b)
        self.ready()
        lib = self.device.lib
        self.assertEqual(lib.snd_pcm_open.call_args.args[1:], (b'delay-fixture', 0, 1))
        self.assertEqual(lib.snd_pcm_set_params.call_args.args[1:], (2, 3, 2, 48000, 1, 64000))
        self.command('play', token='a', epoch=10)
        self.command('next', token='b', epoch=10, end=False)
        self.engine.tick()
        self.assertEqual(self.device.writes[0], (a + b)[:pcm.WRITE_FRAMES * 4])
        self.assertEqual(self.tracks(), [])
        self.assertEqual(self.engine.state, 'buffering')
        self.device.advance(802)
        self.engine.tick()
        self.assertEqual([(e['token'], e['automatic']) for e in self.tracks()], [('a', False)])
        self.device.advance(1)
        self.engine.tick()
        self.assertEqual(len(self.tracks()), 1)
        self.device.advance(1)
        self.engine.tick()
        self.assertEqual(self.tracks()[1], dict(event='track', token='b', epoch=10, automatic=True,
                                                elapsedFrames=1, totalFrames=2900, **{'from': 'a'}))
        self.command('epoch', epoch=11)
        self.command('next', token=None, epoch=10, end=True)
        self.assertTrue(self.events[-1]['rejected'])
        self.assertFalse(self.engine.end)
        self.command('epoch', epoch=9)
        self.assertEqual(self.engine.epoch, 11)
        self.until(lambda: self.engine.state == 'buffering', play=True)
        self.assertEqual(self.device.output, a + b)
        self.command('next', token=None, epoch=11, end=True)
        self.until(lambda: self.engine.state == 'ended')
        self.assertEqual(self.events[-1]['elapsedFrames'], 2900)
        self.assertEqual(lib.snd_pcm_open.call_count, 1)
        lib.snd_pcm_drop.assert_not_called()
        lib.snd_pcm_prepare.assert_not_called()
        lib.snd_pcm_close.assert_not_called()
        self.engine.close()
        self.engine.close()
        lib.snd_pcm_close.assert_called_once()

    def test_pause_restores_both_jobs_after_partial_writes_and_eagain(self):
        a, b = samples(503, 3), samples(1795, 4)
        self.prepare('a', a)
        self.prepare('b', b)
        self.ready()
        self.device.write_results = [73, -errno.EAGAIN, 510, 31, -errno.EAGAIN]
        self.command('play', token='a', epoch=1)
        self.command('next', token='b', epoch=1, end=False)
        self.until(lambda: self.device.pending == a + b)
        self.assertEqual(self.device.output, b'')
        self.device.advance(201)
        self.command('pause', epoch=2)
        self.assertEqual(self.engine.current.elapsed, 201)
        self.assertEqual(self.engine.device_frames, 0)
        self.assertEqual(self.device.lib.snd_pcm_drop.call_count, 1)
        self.assertEqual(self.device.lib.snd_pcm_pause.call_count, 1)
        self.assertEqual(self.device.lib.snd_pcm_prepare.call_count, 1)
        for _ in range(3):
            self.device.advance()
            self.engine.last_time = 0
            self.engine.tick()
            self.assertEqual((self.events[-1]['state'], self.events[-1]['elapsedFrames']),
                             ('paused', 201))
        self.command('resume', epoch=3)
        self.until(lambda: self.engine.current.token == 'b', play=True)
        self.command('next', token=None, epoch=3, end=True)
        self.until(lambda: self.engine.state == 'ended', play=True)
        self.assertEqual(self.device.output, a + b)
        self.assertEqual([e['token'] for e in self.tracks()], ['a', 'b'])

    def test_manual_selection_recovers_unheard_tail_and_unheard_successor(self):
        a, b, c = samples(1300, 5), samples(727, 6), samples(1151, 7)
        for token, data in [('a', a), ('b', b), ('c', c)]:
            self.prepare(token, data)
        self.ready()
        self.command('play', token='a', epoch=5)
        self.command('next', token='c', epoch=5, end=False)
        self.until(lambda: self.device.pending == a + c)
        self.device.advance(511)
        self.command('play', token='b', epoch=6)
        self.assertEqual(self.device.output, a[:511 * 4])
        self.assertEqual(self.device.pending, b'')
        self.assertEqual([e['token'] for e in self.tracks()], ['a'])
        self.command('next', token=None, epoch=6, end=True)
        self.until(lambda: self.engine.state == 'ended', play=True)
        self.command('play', token='a', epoch=7)
        self.command('next', token='c', epoch=7, end=False)
        self.until(lambda: self.engine.current.token == 'c', play=True)
        self.command('next', token=None, epoch=7, end=True)
        self.until(lambda: self.engine.state == 'ended', play=True)
        self.assertEqual(self.device.output, a[:511 * 4] + b + a[511 * 4:] + c)
        self.assertEqual([(e['token'], e['automatic']) for e in self.tracks()],
                         [('a', False), ('b', False), ('a', False), ('c', True)])
        self.assertEqual(self.device.lib.snd_pcm_drop.call_count, 1)

    def test_starvation_waits_for_two_seconds_or_short_eof_and_clock_stops(self):
        first, refill = pcm.START_FRAMES, pcm.BUFFER_FRAMES
        count = first + refill + 311
        data = samples(count, 8)
        source = self.prepare('a', data, available=first - 1, total=700)
        self.command('play', token='a', epoch=1)
        self.command('next', token=None, epoch=1, end=True)
        self.until(lambda: self.engine.current.size == first - 1)
        self.assertFalse(self.engine.current.prepared)
        self.assertFalse(self.device.writes)
        source.publish(first)
        self.until(lambda: self.engine.state == 'buffering' and self.engine.current.elapsed == first,
                   play=True)
        self.assertEqual(self.device.output, data[:first * 4])
        source.publish(first + refill - 1)
        self.until(lambda: self.engine.current.size == refill - 1)
        for _ in range(3):
            self.engine.last_time = 0
            self.engine.tick()
            self.assertEqual(self.events[-1]['elapsedFrames'], first)
            self.assertEqual(self.events[-1]['deviceFrames'], 0)
        source.publish(first + refill)
        self.until(lambda: self.engine.current.elapsed == first + refill and
                   self.engine.state == 'buffering', play=True)
        source.publish(count, complete=True)
        self.until(lambda: self.engine.state == 'ended', play=True)
        self.assertEqual(self.device.output, data)
        self.assertEqual(len(self.tracks()), 1)
        self.assertEqual(self.tracks()[0]['totalFrames'], 700)  # metadata did not end playback

    def test_jobs_stay_bounded_and_close_interrupts_start_read_and_full_ring(self):
        full = self.prepare('full', samples(pcm.BUFFER_FRAMES * 2, 9))
        blocked_read = self.prepare('read', b'', available=0)
        blocked = [self.prepare(str(i), b'', start_blocked=True) for i in range(4)]
        self.until(lambda: self.engine.jobs['full'].size == pcm.BUFFER_FRAMES)
        self.assertTrue(blocked_read.reading.wait(1))
        self.assertTrue(all(source.started.wait(1) for source in blocked))
        self.prepare('too-many', b'')
        self.assertTrue(self.events[-1]['rejected'])
        self.assertEqual(len(self.engine.jobs), 6)
        self.command('play', token='unknown', epoch=0)
        self.assertIn('Unknown decoder token', self.events[-1]['message'])
        self.command('play', token='full', epoch=3)
        self.command('next', token='read', epoch=3, end=False)
        self.until(lambda: self.engine.device_frames == self.device.capacity)
        self.assertEqual(full.decoder.pos, pcm.BUFFER_FRAMES)
        self.command('drop', tokens=['0'])
        self.assertEqual(set(self.engine.jobs), {'full', 'read', '0'})
        self.assertTrue(all(source.closed.wait(1) for source in blocked[1:]))
        threads = [job.thread for job in self.engine.jobs.values()]
        self.command('stop', epoch=4)
        self.assertEqual(self.engine.state, 'idle')
        self.engine.close()
        self.assertFalse(any(thread.is_alive() for thread in threads))
        for source in [full, blocked_read, *blocked]:
            self.assertTrue(source.closed.is_set())
            self.assertEqual(source.decoder.closer, source.decoder.owner)

    def test_underrun_retries_exact_suffix_and_starts_short_tail(self):
        data = samples(903, 10)
        self.prepare('a', data, offset=7)
        self.ready()
        self.command('play', token='a', epoch=1)
        self.command('next', token=None, epoch=1, end=True)
        self.device.write_results = [-errno.EPIPE, 72, -errno.EAGAIN]
        self.until(lambda: len(self.device.pending) == 72 * 4)
        self.device.advance()
        self.device.delay_error = -errno.EPIPE
        self.device.lib.snd_pcm_state.return_value = 2
        self.until(lambda: len(self.device.pending) == (903 - 7 * 48 - 72) * 4)
        self.engine.tick()
        self.device.lib.snd_pcm_start.assert_called_once()
        self.until(lambda: self.engine.state == 'ended', play=True)
        self.assertEqual(self.device.output, data[7 * 48 * 4:])
        self.assertEqual(self.engine.current.elapsed, 903)
        self.assertEqual(self.device.lib.snd_pcm_recover.call_count, 2)

    def test_failed_queued_successor_returns_the_current_tracks_tail(self):
        a, c = samples(1581, 12), samples(317, 13)
        self.prepare('a', a)
        failed = self.prepare('b', samples(pcm.START_FRAMES, 14), available=pcm.START_FRAMES)
        self.prepare('c', c)
        self.ready()
        self.command('play', token='a', epoch=1)
        self.command('next', token='b', epoch=1, end=False)
        self.until(lambda: self.engine.next.submitted > 0)
        self.device.advance(611)
        with failed.condition:
            failed.error = RuntimeError('credentials https://example.invalid/private')
            failed.error.code = 'DOWNLOAD'
            failed.condition.notify_all()
        self.until(lambda: any(e['event'] == 'error' for e in self.events))
        error = next(e for e in self.events if e['event'] == 'error')
        self.assertEqual((error['token'], error['epoch'], error['code']), ('b', 1, 'DOWNLOAD'))
        self.assertNotIn('private', json.dumps(error))
        self.assertEqual(self.device.output, a[:611 * 4])
        self.assertIsNone(self.engine.next)
        self.command('next', token='c', epoch=1, end=True)
        self.until(lambda: self.engine.state == 'ended', play=True)
        self.assertEqual(self.device.output, a + c)
        self.assertEqual([e['token'] for e in self.tracks()], ['a', 'c'])

    def test_unresumable_suspend_replays_unconfirmed_queue(self):
        data = samples(1310, 15)
        self.prepare('a', data)
        self.ready()
        self.command('play', token='a', epoch=1)
        self.command('next', token=None, epoch=1, end=True)
        self.until(lambda: self.device.pending == data)
        self.device.advance(127)
        self.engine.tick()
        self.device.delay_error = -errno.ESTRPIPE
        self.device.lib.snd_pcm_resume.return_value = -errno.ENOSYS
        self.device.lib.snd_pcm_prepare.side_effect = self.device.drop
        self.engine.tick()
        self.assertEqual(self.engine.device_frames, 0)
        self.assertEqual(self.engine.current.elapsed, 127)
        self.until(lambda: self.engine.state == 'ended', play=True)
        self.assertEqual(self.device.output, data)
        self.assertEqual(len(self.tracks()), 1)


class FileClockTests(unittest.TestCase):
    def test_only_elapsed_samples_are_written_and_pause_returns_fifo_depth(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(pcm.time, 'monotonic_ns') as clock:
            path = Path(tmp) / 'output.pcm'
            clock.return_value = 0
            sink = pcm.FileSink(path)
            self.addCleanup(sink.close)
            data = samples(2000, 11)
            self.assertEqual(sink.write(data), 2000)
            self.assertEqual(path.read_bytes(), b'')
            clock.return_value = 10000000
            self.assertEqual(sink.discard(), 1520)
            self.assertEqual(path.read_bytes(), data[:480 * 4])
            clock.return_value += 5000000000
            self.assertEqual(sink.write(data[480 * 4:]), 1520)
            self.assertEqual(sink.delay(), 1520)
            clock.return_value += 100000000
            self.assertEqual(sink.delay(), 0)
            self.assertEqual(path.read_bytes(), data)


class PipeWorker:
    def __init__(self, path, fast=True):
        argv = [sys.executable, '-I', '-B', str(SERVICE / 'pcm_engine.py'), '--sink', 'file:' + str(path)]
        if fast:
            argv.append('--fast')
        self.proc = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE, bufsize=0, cwd='/', env={})
        self.events = []
        self.partial = b''
        self.index = 0

    def commands(self, *commands):
        self.proc.stdin.write(b''.join(json.dumps(cmd).encode() + b'\n' for cmd in commands))

    def until(self, predicate, timeout=5):
        deadline = time.monotonic() + timeout
        while True:
            while self.index < len(self.events):
                event = self.events[self.index]
                self.index += 1
                if predicate(event):
                    return event
                if event['event'] == 'error':
                    raise AssertionError(event)
            left = deadline - time.monotonic()
            if left <= 0 or not select.select([self.proc.stdout], [], [], left)[0]:
                raise AssertionError('Worker timeout: %r' % self.events[-6:])
            block = os.read(self.proc.stdout.fileno(), 65536)
            if not block:
                raise AssertionError('Worker exited: %r' % self.proc.stderr.read(1000))
            lines = (self.partial + block).split(b'\n')
            self.partial = lines.pop()
            self.events.extend(json.loads(line) for line in lines)

    def close(self):
        try:
            if self.proc.poll() is None:
                self.proc.terminate()
                try:
                    self.proc.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    self.proc.kill()
                    self.proc.wait()
        finally:
            self.proc.stdin.close()
            self.proc.stdout.close()
            self.proc.stderr.close()


class ControlPipeTests(unittest.TestCase):
    def test_unavailable_alsa_only_emits_error_and_exits_unsuccessfully(self):
        run = subprocess.run([sys.executable, '-I', '-B', str(SERVICE / 'pcm_engine.py'),
                              '--sink', 'alsa:__yamusic_missing_pcm_for_test__'],
                             input=b'', capture_output=True, timeout=3, cwd='/', env={})
        self.assertNotEqual(run.returncode, 0)
        error = json.loads(run.stdout)
        self.assertEqual((error['event'], error['code'], error['token']), ('error', 'ALSA', None))

    def test_full_event_pipe_does_not_block_stdin_eof(self):
        with tempfile.TemporaryDirectory() as tmp:
            worker = PipeWorker(Path(tmp) / 'out.pcm')
            self.addCleanup(worker.close)
            worker.until(lambda e: e['event'] == 'ready')
            fcntl.fcntl(worker.proc.stdout, fcntl.F_SETPIPE_SZ, 4096)
            request = dict(cmd='play', token='unknown', epoch=1)
            worker.commands(*([request] * 100))
            worker.proc.stdin.close()
            self.assertEqual(worker.proc.wait(timeout=2), 0)


def preparation(token, path):
    return dict(cmd='prepare', token=token, path=str(path), completePath=str(path) + '.done',
                errorPath=str(path) + '.failed', offsetMs=0)


def encode(path, hz, rate, duration, channels):
    src = 'sine=frequency=%s:sample_rate=%s:duration=%s' % (hz, rate, duration)
    subprocess.run([FFMPEG, '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', src, '-ac',
                    str(channels), '-c:a', 'libmp3lame', '-b:a', '256k', '-y', str(path)],
                   check=True, timeout=10)


def reference(path, offset=0):
    from pcm_codec import Decoder
    decoder = Decoder(str(path), '', '', offset)
    try:
        decoder.start()
        blocks = []
        while block := decoder.read(4096):
            blocks.append(block)
        return b''.join(blocks)
    finally:
        decoder.close()


@unittest.skipUnless((SERVICE / 'pcm_codec.py').is_file() and (SERVICE / 'vendor/libympcm.so').is_file()
                     and os.path.isfile(FFMPEG), 'production host codec and FFmpeg required')
class RealWorkerTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.directory = Path(tmp.name)
        self.output = self.directory / 'output.pcm'

    def worker(self, fast=True):
        worker = PipeWorker(self.output, fast=fast)
        self.addCleanup(worker.close)
        self.assertEqual(worker.until(lambda e: e['event'] == 'ready'),
                         dict(event='ready', live=False, rate=48000, channels=2))
        return worker

    def test_cli_natural_output_equals_two_independent_decodes(self):
        a, b = self.directory / 'a.mp3', self.directory / 'b.mp3'
        encode(a, 317, 48000, '0.81375', 2)
        encode(b, 1277, 32000, '1.125', 1)
        references = []
        for path in (a, b):
            decoded = reference(path)
            ff = subprocess.check_output([FFMPEG, '-nostdin', '-v', 'error', '-i', str(path),
                                          '-ar', '48000', '-ac', '2', '-f', 's16le', '-'], timeout=10)
            self.assertEqual(len(decoded), len(ff))
            native, independent = array.array('h', decoded), array.array('h', ff)
            # FFmpeg mixes mono to stereo with a different gain. Normalize one
            # interior segment before comparing phase and waveform across decoders.
            x, y = native[1024:-1024:11], independent[1024:-1024:11]
            xy = sum(s * t for s, t in zip(x, y))
            gain = xy / sum(s * s for s in x)
            self.assertGreater(gain, 0.5)
            self.assertLess(sum((s * gain - t) ** 2 for s, t in zip(x, y)),
                            sum(t * t for t in y) * 0.0001)
            references.append(decoded)
            Path(str(path) + '.done').touch()
        worker = self.worker()
        worker.commands(preparation('a', a), preparation('b', b))
        for _ in range(2):
            worker.until(lambda e: e['event'] == 'prepared')
        worker.commands(dict(cmd='play', epoch=3, token='a'), dict(cmd='next', epoch=3, token='b'))
        track = worker.until(lambda e: e['event'] == 'track' and e['token'] == 'b')
        self.assertEqual((track['from'], track['automatic'], track['epoch']), ('a', True, 3))
        worker.commands(dict(cmd='epoch', epoch=4), dict(cmd='next', epoch=4, token=None, end=True))
        ended = worker.until(lambda e: e.get('state') == 'ended')
        self.assertEqual(ended['elapsedFrames'], len(references[1]) // 4)
        self.assertEqual(ended['deviceFrames'], 0)
        worker.commands(dict(cmd='close'))
        self.assertEqual(worker.proc.wait(timeout=2), 0)
        self.assertEqual(self.output.read_bytes(), b''.join(references))

    def test_growing_mp3_is_heard_before_marker_and_rebuffer_is_sample_exact(self):
        original = self.directory / 'original.mp3'
        growing = self.directory / 'growing.part'
        encode(original, 793, 48000, '6.375', 2)
        encoded = original.read_bytes()
        expected = reference(original)
        cut = 96 * 1024 + 37  # inside a frame and well before the complete file
        self.assertGreater(len(encoded), cut)
        growing.write_bytes(encoded[:cut])
        worker = self.worker()
        worker.commands(preparation('g', growing), dict(cmd='play', token='g', epoch=9),
                        dict(cmd='next', token=None, epoch=9, end=True))
        worker.until(lambda e: e.get('state') == 'playing')
        wait = worker.until(lambda e: e.get('state') == 'buffering' and e['elapsedFrames'] > 0)
        heard = wait['elapsedFrames']
        self.assertGreaterEqual(heard, pcm.START_FRAMES)
        self.assertEqual(self.output.read_bytes(), expected[:heard * 4])
        for _ in range(2):
            tick = worker.until(lambda e: e['event'] == 'time')
            self.assertEqual((tick['state'], tick['elapsedFrames'], tick['deviceFrames']),
                             ('buffering', heard, 0))
        with growing.open('ab') as out:
            out.write(encoded[cut:])
        Path(str(growing) + '.done').touch()
        ended = worker.until(lambda e: e.get('state') == 'ended')
        self.assertEqual(ended['elapsedFrames'], len(expected) // 4)
        self.assertEqual(self.output.read_bytes(), expected)
        self.assertEqual(sum(e['event'] == 'track' for e in worker.events), 1)

    def test_paced_cli_pause_and_resume_with_a_real_decoder_offset(self):
        path = self.directory / 'offset.mp3'
        encode(path, 1879, 48000, '1.25', 2)
        Path(str(path) + '.done').touch()
        start = 137
        expected = reference(path, start)
        worker = self.worker(fast=False)
        prepare = preparation('s', path)
        prepare['offsetMs'] = start
        worker.commands(prepare, dict(cmd='play', token='s', epoch=1),
                        dict(cmd='next', token=None, epoch=1, end=True))
        worker.until(lambda e: e['event'] == 'time' and e['state'] == 'playing')
        worker.commands(dict(cmd='pause', epoch=2))
        paused = worker.until(lambda e: e.get('state') == 'paused')
        heard = paused['elapsedFrames'] - start * 48
        self.assertGreater(heard, 0)
        self.assertLess(heard * 4, len(expected))
        self.assertEqual(self.output.read_bytes(), expected[:heard * 4])
        tick = worker.until(lambda e: e['event'] == 'time' and e['state'] == 'paused')
        self.assertEqual(tick['elapsedFrames'], paused['elapsedFrames'])
        self.assertEqual(tick['deviceFrames'], 0)
        worker.commands(dict(cmd='resume', epoch=3))
        ended = worker.until(lambda e: e.get('state') == 'ended')
        self.assertEqual(ended['elapsedFrames'], start * 48 + len(expected) // 4)
        self.assertEqual(self.output.read_bytes(), expected)
        self.assertEqual(sum(e['event'] == 'track' for e in worker.events), 1)

    def test_eof_close_and_sigterm_interrupt_growing_decoder(self):
        for action in ('EOF', 'close', 'SIGTERM'):
            with self.subTest(action=action):
                worker = self.worker()
                growing = self.directory / 'waiting.part'
                growing.touch()
                worker.commands(preparation('g', growing), dict(cmd='play', epoch=1, token='g'))
                worker.until(lambda e: e['event'] == 'time' and e['state'] == 'buffering')
                if action == 'EOF':
                    worker.proc.stdin.close()
                elif action == 'close':
                    worker.commands(dict(cmd='close'))
                else:
                    worker.proc.terminate()
                self.assertEqual(worker.proc.wait(timeout=2), 0)
                self.assertEqual(worker.proc.stderr.read(), b'')

    def test_codec_and_download_failures_are_distinct_and_markers_stay_private(self):
        worker = self.worker()
        for code in ('DECODE', 'DOWNLOAD'):
            path = self.directory / (code + '.part')
            path.write_bytes(b'not an MP3 frame')
            marker = Path(str(path) + ('.failed' if code == 'DOWNLOAD' else '.done'))
            marker.write_text('https://example.invalid/private')
            worker.commands(preparation(code, path))
            error = worker.until(lambda e: e['event'] == 'error')
            self.assertEqual((error['token'], error['code'], error['epoch']), (code, code, 0))
            self.assertNotIn('private', json.dumps(error))
            self.assertNotIn(str(path), json.dumps(error))
            self.assertTrue(marker.is_file())


if __name__ == '__main__':
    unittest.main()
