# SPDX-License-Identifier: GPL-3.0-or-later
"""Persistent 48 kHz stereo S16_LE output worker. JSON lines use cmd / event."""
import argparse
import ctypes
import errno
import json
import os
import select
import signal
import sys
import threading
import time
from collections import deque
from array import array


RATE = 48000
CHANNELS = 2
FRAME_BYTES = 4
START_FRAMES = RATE // 2
BUFFER_FRAMES = RATE * 2
MAX_JOBS = 6
READ_FRAMES = 4096
WRITE_FRAMES = 2048
LATENCY_US = 64000
DEFAULT_SINK = 'alsa:smartx:MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL'


class SinkError(Exception):
    pass


class QueueReset(Exception):
    """The device lost its queue without supplying a final playback position."""


class AlsaSink:
    live = True

    def __init__(self, device):
        self.channels = 8 if device == DEFAULT_SINK.partition(':')[2] else CHANNELS
        try:
            lib = ctypes.CDLL('libasound.so.2')
            handle = ctypes.c_void_p
            integer, uint, frames = ctypes.c_int, ctypes.c_uint, ctypes.c_long
            signatures = {
                'open': (integer, [ctypes.POINTER(handle), ctypes.c_char_p, integer, integer]),
                'set_params': (integer, [handle, integer, integer, uint, uint, integer, uint]),
                'writei': (frames, [handle, ctypes.c_void_p, ctypes.c_ulong]),
                'delay': (integer, [handle, ctypes.POINTER(frames)]),
                'recover': (integer, [handle, integer, integer]),
                'pause': (integer, [handle, integer]),
                'state': (integer, [handle]),
            }
            for name in ('resume', 'prepare', 'start', 'drop', 'close'):
                signatures[name] = (integer, [handle])
            for name, (result, args) in signatures.items():
                function = getattr(lib, 'snd_pcm_' + name)
                function.restype, function.argtypes = result, args
        except (OSError, AttributeError):
            raise SinkError('ALSA library unavailable') from None
        self.lib = lib
        self.pcm = handle()
        self._check(lib.snd_pcm_open(ctypes.byref(self.pcm), os.fsencode(device), 0, 1), 'open')
        try:
            # S16_LE, RW_INTERLEAVED, software resampling permitted.
            self._check(lib.snd_pcm_set_params(self.pcm, 2, 3, self.channels, RATE, 1, LATENCY_US),
                        'set_params')
        except BaseException:
            self.close()
            raise

    @staticmethod
    def _check(rc, operation):
        if rc < 0:
            raise SinkError('snd_pcm_%s failed (%d)' % (operation, rc))

    def _recover(self, rc, operation):
        if rc in (-errno.EAGAIN, -errno.EINTR):
            return None
        if rc == -errno.EPIPE:
            # Playback underrun: the device exhausted the frames it accepted.
            self._check(self.lib.snd_pcm_recover(self.pcm, rc, 1), 'recover')
            return 0
        if rc == -errno.ESTRPIPE:
            # snd_pcm_recover can sleep indefinitely trying to resume a suspend.
            resumed = self.lib.snd_pcm_resume(self.pcm)
            if resumed in (0, -errno.EAGAIN, -errno.EINTR):
                return None
            self._check(self.lib.snd_pcm_prepare(self.pcm), 'prepare')
            raise QueueReset
        self._check(rc, operation)

    def write(self, pcm):
        frames = len(pcm) // FRAME_BYTES
        if self.channels == 8:
            stereo = array('h');stereo.frombytes(pcm)
            left, right = stereo[::2], stereo[1::2]
            output = array('h', [0]) * (frames * 8)
            for pair in range(4):
                output[pair*2::8], output[pair*2+1::8] = left, right
            pcm = output.tobytes()
        rc = self.lib.snd_pcm_writei(self.pcm, pcm, frames)
        if rc < 0:
            self._recover(rc, 'writei')
            return 0
        return rc

    def delay(self):
        frames = ctypes.c_long()
        rc = self.lib.snd_pcm_delay(self.pcm, ctypes.byref(frames))
        if rc < 0:
            return self._recover(rc, 'delay')
        return max(0, frames.value)

    def start_tail(self):
        # A short last buffer can fall below ALSA's automatic start threshold.
        if self.lib.snd_pcm_state(self.pcm) == 2:  # SND_PCM_STATE_PREPARED
            rc = self.lib.snd_pcm_start(self.pcm)
            if rc < 0:
                self._recover(rc, 'start')

    def discard(self):
        # Freeze the hardware cursor when the PCM supports pause. On plugins
        # without pause, take the delay snapshot immediately before the drop.
        if self.lib.snd_pcm_state(self.pcm) == 3:  # SND_PCM_STATE_RUNNING
            self.lib.snd_pcm_pause(self.pcm, 1)
        frames = ctypes.c_long()
        rc = self.lib.snd_pcm_delay(self.pcm, ctypes.byref(frames))
        self._check(self.lib.snd_pcm_drop(self.pcm), 'drop')
        self._check(self.lib.snd_pcm_prepare(self.pcm), 'prepare')
        if rc == -errno.EPIPE:
            return 0
        if rc in (-errno.EAGAIN, -errno.EINTR, -errno.ESTRPIPE):
            return None
        self._check(rc, 'delay')
        return max(0, frames.value)

    def close(self):
        if self.pcm:
            self.lib.snd_pcm_close(self.pcm)
            self.pcm = None


class FileSink:
    """Host test sink. Commit only heard bytes to the raw file."""
    live = False
    capacity = RATE * LATENCY_US // 1000000

    def __init__(self, path, fast=False):
        self.file = open(path, 'wb', buffering=0)
        self.fast = fast
        self.pending = bytearray()
        self.last_ns = time.monotonic_ns()
        self.fraction = 0

    def _advance(self):
        now = time.monotonic_ns()
        ticks = (now - self.last_ns) * RATE + self.fraction
        self.last_ns = now
        frames, self.fraction = divmod(ticks, 1000000000)
        size = min(frames * FRAME_BYTES, len(self.pending))
        if size:
            self._write_file(self.pending[:size])
            del self.pending[:size]
        if not self.pending:
            self.fraction = 0

    def _write_file(self, data):
        if self.file.write(data) != len(data):
            raise SinkError('Short write to PCM output file')

    def write(self, pcm):
        if self.fast:
            self._write_file(pcm)
            return len(pcm) // FRAME_BYTES
        self._advance()
        size = min(len(pcm), self.capacity * FRAME_BYTES - len(self.pending))
        self.pending.extend(pcm[:size])
        return size // FRAME_BYTES

    def delay(self):
        if not self.fast:
            self._advance()
        return len(self.pending) // FRAME_BYTES

    def start_tail(self):
        pass

    def discard(self):
        pending = self.delay()
        self.pending.clear()
        self.fraction = 0
        return pending

    def close(self):
        self.file.close()


def make_decoder(*args):
    if __package__:
        from .pcm_codec import Decoder
    else:
        from pcm_codec import Decoder
    return Decoder(*args)


class DecodeTask:
    """One decoder thread and one ring of decoded, still-unheard stereo frames."""

    def __init__(self, token, path, complete_path, error_path, offset_ms, factory):
        self.token = token
        self.args = (path, complete_path, error_path, offset_ms)
        self.factory = factory
        self.condition = threading.Condition()
        self.ring = bytearray(BUFFER_FRAMES * FRAME_BYTES)
        self.head = self.size = self.submitted = 0
        self.elapsed = offset_ms * (RATE // 1000)
        self.total = 0
        self.eof = self.prepared = self.cancelled = False
        self.failure = None
        self.failure_reported = False
        self.decoder = None
        self.thread = threading.Thread(target=self._decode, name='pcm-decoder')

    def _decode(self):
        decoder = None
        try:
            decoder = self.factory(*self.args)
            with self.condition:
                if self.cancelled:
                    return
                self.decoder = decoder
            decoder.start()
            with self.condition:
                self.total = decoder.total_frames
            while True:
                with self.condition:
                    self.condition.wait_for(lambda: self.cancelled or self.size < BUFFER_FRAMES)
                    if self.cancelled:
                        return
                    request = min(READ_FRAMES, BUFFER_FRAMES - self.size)
                data = decoder.read(request)
                count, extra = divmod(len(data), FRAME_BYTES)
                if extra or count > request:
                    raise ValueError('invalid PCM frame count')
                with self.condition:
                    if self.cancelled:
                        return
                    self.total = decoder.total_frames
                    if not count:
                        if not self.total:
                            self.total = self.elapsed + self.size
                        self.eof = True
                        return
                    tail = (self.head + self.size) % BUFFER_FRAMES
                    first = min(count, BUFFER_FRAMES - tail)
                    start, size = tail * FRAME_BYTES, first * FRAME_BYTES
                    self.ring[start:start + size] = data[:size]
                    if first < count:
                        self.ring[:len(data) - size] = data[size:]
                    self.size += count
                del data
        except Exception as exc:
            download = getattr(exc, 'code', None) == 'DOWNLOAD' or os.path.isfile(self.args[2])
            with self.condition:
                if not self.cancelled:
                    self.failure = ('DOWNLOAD', 'Track download failed') if download else (
                        'DECODE', 'Could not decode local audio')
        finally:
            # cancel() cannot race close(). start/read/close have one owner.
            with self.condition:
                self.decoder = None
            if decoder is not None:
                try:
                    decoder.close()
                except Exception:
                    with self.condition:
                        if not self.cancelled and not self.failure:
                            self.failure = ('DECODE', 'Could not close the decoder')

    def cancel(self):
        with self.condition:
            if not self.cancelled:
                self.cancelled = True
                self.condition.notify_all()
                if self.decoder is not None:
                    self.decoder.cancel()

    def peek(self, limit):
        """Return available slices past the device cursor and actual EOF at their end."""
        with self.condition:
            available = self.size - self.submitted
            count = min(limit, available)
            start = (self.head + self.submitted) % BUFFER_FRAMES
            first = min(count, BUFFER_FRAMES - start)
            ring = memoryview(self.ring)
            parts = []
            if first:
                parts.append(ring[start * FRAME_BYTES:(start + first) * FRAME_BYTES])
            if first < count:
                parts.append(ring[:(count - first) * FRAME_BYTES])
            return parts, count, self.eof and count == available

    def hear(self, frames):
        with self.condition:
            self.head = (self.head + frames) % BUFFER_FRAMES
            self.size -= frames
            self.submitted -= frames
            self.elapsed += frames
            self.condition.notify()


class CommandError(Exception):
    pass


def integer(value):
    return type(value) is int and value >= 0


def token_id(value):
    return (isinstance(value, str) and bool(value)) or integer(value)


class Engine:
    """The control loop owns the sink, the accepted-frame ledger and stdout events."""

    def __init__(self, sink, emit, decoder_factory=make_decoder):
        self.sink = sink
        self.emit = emit
        self.factory = decoder_factory
        self.jobs = {}
        self.retiring = []
        self.ledger = deque()
        self.device_frames = 0
        self.current = self.next = None
        self.last_heard = None
        self.announced = self.end = self.paused = False
        self.epoch = 0
        self.state = 'idle'
        self.gate = START_FRAMES
        self.last_time = time.monotonic()
        self.closed = False
        self.emit({'event': 'ready', 'rate': RATE, 'channels': CHANNELS, 'live': sink.live})

    def _status(self, event):
        job = self.current
        self.emit({'event': event, 'state': self.state, 'epoch': self.epoch,
                   'token': job.token if job else None, 'elapsedFrames': job.elapsed if job else 0,
                   'totalFrames': job.total if job else 0, 'deviceFrames': self.device_frames})

    def _state(self, state, force=False):
        if self.state != state or force:
            self.state = state
            self._status('state')

    def _heard(self, delay):
        # (total written - snd_pcm_delay) - already settled == ledger length - delay.
        if delay is None:
            return
        pending = min(self.device_frames, max(0, delay))
        advanced = self.device_frames - pending
        self.device_frames = pending
        while advanced:
            job, frames = self.ledger[0]
            heard = min(advanced, frames)
            advanced -= heard
            if heard == frames:
                self.ledger.popleft()
            else:
                self.ledger[0] = (job, frames - heard)
            job.hear(heard)
            automatic = job is not self.current
            if automatic:
                self.current, self.next = job, None
                self.gate = 0
            if automatic or not self.announced:
                self.emit({'event': 'track', 'from': self.last_heard, 'token': job.token,
                           'epoch': self.epoch, 'automatic': automatic,
                           'elapsedFrames': job.elapsed, 'totalFrames': job.total})
                self.last_heard, self.announced = job.token, True
            self._state('playing', force=automatic)

    def _restore(self):
        # Ring heads move only on confirmed playback. Rewinding these cursors
        # exposes every unheard slice at its original position, including next.
        for job, frames in self.ledger:
            job.submitted -= frames
        self.ledger.clear()
        self.device_frames = 0

    def _discard(self):
        if self.device_frames:
            self._heard(self.sink.discard())
            self._restore()

    def _retire(self, jobs):
        for job in jobs:
            job.cancel()
            self.retiring.append(job)
            del self.jobs[job.token]
        self._reap()

    def _reap(self):
        for job in self.retiring[:]:
            if not job.thread.is_alive():
                job.thread.join()
                self.retiring.remove(job)

    def _prepare(self, cmd):
        token = cmd.get('token')
        if not token_id(token):
            raise CommandError('Invalid prepare token')
        paths = [cmd.get('path'), cmd.get('completePath', ''), cmd.get('errorPath', '')]
        offset = cmd.get('offsetMs', 0)
        if not paths[0] or not all(isinstance(path, str) and '\0' not in path for path in paths):
            raise CommandError('Expected local audio and marker paths')
        if not integer(offset):
            raise CommandError('Invalid offsetMs')
        if token in self.jobs:
            if self.jobs[token].args != (*paths, offset):
                raise CommandError('Token already prepared with different arguments')
            return
        if len(self.jobs) >= MAX_JOBS:
            raise CommandError('Six decoder jobs already prepared')
        self._reap()
        if len(self.jobs) + len(self.retiring) >= MAX_JOBS:
            # Reuse a cancelled slot only after its decoding thread has exited.
            self.retiring[0].thread.join()
            self._reap()
        job = DecodeTask(token, *paths, offset, self.factory)
        self.jobs[token] = job
        try:
            job.thread.start()
        except RuntimeError:
            del self.jobs[token]
            raise CommandError('Could not start decoder thread') from None

    def _job(self, token):
        if not token_id(token) or token not in self.jobs:
            raise CommandError('Unknown decoder token')
        job = self.jobs[token]
        if job.failure:
            raise CommandError('Decoder job failed')
        return job

    def command(self, cmd):
        """Apply one JSON command. Return False for an orderly close."""
        try:
            if not isinstance(cmd, dict):
                raise CommandError('Expected a command object')
            op = cmd.get('cmd')
            if op == 'close':
                return False
            if op == 'prepare':
                self._prepare(cmd)
                return True
            if op == 'drop':
                wanted = cmd.get('tokens')
                if not isinstance(wanted, list) or not all(token_id(t) for t in wanted):
                    raise CommandError('Expected a list of tokens to keep')
                pinned = {job for job, _ in self.ledger}
                pinned.update((self.current, self.next))
                keep = set(wanted)
                self._retire([job for t, job in self.jobs.items() if t not in keep and job not in pinned])
                return True
            if op not in ('play', 'next', 'pause', 'resume', 'epoch', 'stop'):
                raise CommandError('Unknown engine command')
            epoch = cmd.get('epoch')
            if not integer(epoch) or epoch < self.epoch or (op == 'next' and epoch != self.epoch):
                raise CommandError('Command epoch does not match active playback')
            if op == 'next':
                if self.current is None:
                    raise CommandError('No active track')
                job = self._job(cmd['token']) if cmd.get('token') is not None else None
                if job is self.current:
                    raise CommandError('A successor needs a separate decoder token')
                if self.next is not None and self.next is not job and self.next.submitted:
                    raise CommandError('Successor already in device queue')
                self.next, self.end = job, cmd.get('end') is True
            elif op == 'play':
                job = self._job(cmd.get('token'))
                self._discard()
                self.current, self.next, self.epoch = job, None, epoch
                self.gate = START_FRAMES
                self.announced = self.end = self.paused = False
                self._state('buffering', force=True)
            elif op == 'stop':
                try:
                    self._discard()
                finally:
                    self._restore()
                    self.epoch = epoch
                    self.current = self.next = self.last_heard = None
                    self.paused = self.announced = self.end = False
                    self._retire(list(self.jobs.values()))
                self._state('idle', force=True)
            elif op == 'epoch':
                self.epoch = epoch
            else:
                if self.current is None:
                    raise CommandError('No active track')
                if op == 'resume' and self.current.failure:
                    raise CommandError('Decoder job failed')
                if op == 'pause':
                    self._discard()
                    self.paused = True
                    self.epoch = epoch
                    self._state('paused', force=True)
                else:
                    self.epoch = epoch
                    if self.paused:
                        self.paused = False
                        self._state('buffering')
        except CommandError as exc:
            token = cmd.get('token') if isinstance(cmd, dict) else None
            epoch = cmd.get('epoch') if isinstance(cmd, dict) else None
            self.emit({'event': 'error', 'epoch': epoch if integer(epoch) else self.epoch,
                       'token': token if token_id(token) else None, 'code': 'DECODE',
                       'rejected': True, 'message': str(exc)})
        except (SinkError, OSError) as exc:
            self._sink_error(exc)
        return True

    def _sink_error(self, exc):
        self.emit({'event': 'error', 'token': self.current.token if self.current else None,
                   'epoch': self.epoch, 'code': 'ALSA',
                   'message': str(exc) if isinstance(exc, SinkError) else 'PCM output failed'})
        self._state('error')

    def _check_jobs(self):
        for job in self.jobs.values():
            with job.condition:
                failure = job.failure
                size, total = job.size, job.total
                prepared = not job.prepared and (size >= START_FRAMES or job.eof)
            if failure and not job.failure_reported:
                job.failure_reported = True
                if job is self.current or job.submitted:
                    self._discard()
                if job is self.current:
                    self._state('error')
                if job is self.next:
                    self.next = None
                self.emit({'event': 'error', 'token': job.token, 'epoch': self.epoch,
                           'code': failure[0], 'message': failure[1]})
            elif prepared and not failure:
                job.prepared = True
                self.emit({'event': 'prepared', 'token': job.token, 'bufferedFrames': size,
                           'totalFrames': total})

    def _output(self):
        job = self.current
        if not job or self.paused or self.state == 'error':
            return False
        if self.device_frames:
            self._heard(self.sink.delay())
            job = self.current
        if not job.prepared or (self.gate and job.size < self.gate and not job.eof):
            return False
        self.gate = 0
        parts, count, at_end = job.peek(WRITE_FRAMES)
        if at_end and self.next and self.next.prepared:
            more, _, _ = self.next.peek(WRITE_FRAMES - count)
            parts.extend(more)
        if parts:
            pcm = b''.join(parts)
            accepted = self.sink.write(pcm)
            if not 0 <= accepted <= len(pcm) // FRAME_BYTES:
                raise SinkError('Invalid PCM write count')
            first = min(accepted, count)
            for owner, frames in ((job, first), (self.next, accepted - first)):
                if frames:
                    owner.submitted += frames
                    self.device_frames += frames
                    if self.ledger and self.ledger[-1][0] is owner:
                        self.ledger[-1] = (owner, self.ledger[-1][1] + frames)
                    else:
                        self.ledger.append((owner, frames))
            # A partial/full-device write gets a short poll interval, including
            # on sinks that make a few more frames available every syscall.
            return accepted == len(pcm) // FRAME_BYTES
        if self.device_frames:
            self.sink.start_tail()
        elif at_end:
            if self.next and self.next.eof and not self.next.size:
                self.emit({'event': 'error', 'token': self.next.token, 'epoch': self.epoch,
                           'code': 'DECODE', 'message': 'Successor contains no audio frames'})
                self.next = None
            self._state('ended' if self.end and not self.next else 'buffering')
        else:
            self.gate = BUFFER_FRAMES
            self._state('buffering')
        return False

    def tick(self):
        wrote = False
        now = time.monotonic()
        report_time = now - self.last_time >= 0.1
        try:
            self._reap()
            self._check_jobs()
            wrote = self._output()
            if report_time and self.device_frames and self.state != 'error':
                self._heard(self.sink.delay())
        except QueueReset:
            self._restore()
            self._state('buffering')
        except (SinkError, OSError) as exc:
            self._sink_error(exc)
        if report_time:
            self.last_time = now
            self._status('time')
        return wrote

    def close(self):
        if self.closed:
            return
        self.closed = True
        jobs = [*self.jobs.values(), *self.retiring]
        try:
            for job in jobs:
                job.cancel()
            if self.device_frames:
                self.sink.discard()
        finally:
            try:
                self.sink.close()
            finally:
                for job in jobs:
                    job.thread.join()
                self.jobs.clear()
                self.retiring.clear()
                self.ledger.clear()
                self.current = self.next = None
                self.device_frames = 0


class JsonOutput:
    def __init__(self):
        self.fd = sys.stdout.fileno()
        os.set_blocking(self.fd, False)
        self.pending = bytearray()
        self.lock = threading.Lock()

    def _flush(self):
        if self.pending:
            try:
                count = os.write(self.fd, self.pending)
            except BlockingIOError:
                return
            except BrokenPipeError:
                raise EOFError from None
            del self.pending[:count]

    def flush(self):
        with self.lock:
            self._flush()

    def __call__(self, event):
        with self.lock:
            self._flush()
            if self.pending and event['event'] == 'time':
                return
            line = (json.dumps(event, separators=(',', ':')) + '\n').encode('ascii')
            if len(self.pending) + len(line) > 1024 * 1024:
                raise BufferError('Controller is not reading playback events')
            self.pending.extend(line)
            self._flush()


def run_worker(engine, fd, stopping, output):
    poll = select.poll()
    poll.register(fd, select.POLLIN)
    partial = b''
    while not stopping():
        wrote = engine.tick()
        output.flush()
        active = engine.state in ('playing', 'buffering')
        timeout = 0 if wrote else (5 if active else 50)
        if not poll.poll(timeout):
            continue
        block = os.read(fd, 16384)
        if not block:
            return
        lines = (partial + block).split(b'\n')
        partial = lines.pop()
        for line in lines:
            if len(line) > 65536:
                engine.command(None)
                return
            try:
                cmd = json.loads(line)
            except (ValueError, RecursionError):
                cmd = None
            if not engine.command(cmd):
                return
        if len(partial) > 65536:
            engine.command(None)
            return


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--sink', default=DEFAULT_SINK)
    parser.add_argument('--fast', action='store_true', help='unpaced raw file output for tests')
    args = parser.parse_args(argv)
    kind, _, target = args.sink.partition(':')
    if not target or kind not in ('alsa', 'file') or (args.fast and kind != 'file'):
        parser.error('expected an ALSA device or a test file sink (--fast requires file)')
    if kind == 'file' and not os.path.isabs(target):
        parser.error('file sink requires an absolute path')
    output = JsonOutput()
    stopping = False

    def stop(signum, frame):
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        try:
            sink = AlsaSink(target) if kind == 'alsa' else FileSink(target, args.fast)
        except (OSError, SinkError) as exc:
            output({'event': 'error', 'epoch': 0, 'token': None, 'code': 'ALSA',
                    'message': str(exc) if isinstance(exc, SinkError) else 'Cannot open PCM output'})
            return 1
        engine = None
        try:
            engine = Engine(sink, output)
            run_worker(engine, sys.stdin.fileno(), lambda: stopping, output)
        finally:
            if engine is None:
                sink.close()
            else:
                engine.close()
    except (EOFError, BrokenPipeError):
        return 0
    except (OSError, SinkError, BufferError):
        return 1
    return 0


if __name__ == '__main__':
    if not __package__:
        # Node launches this script with -I and cwd=/ on the MGU.
        sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
    sys.exit(main())
