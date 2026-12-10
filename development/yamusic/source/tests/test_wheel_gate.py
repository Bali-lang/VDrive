"""Host child with the vsomeip v2 headers, a CommonAPI DSO and the actual upstream interposer."""
import json
import os
from pathlib import Path
import select
import shutil
import stat
import struct
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'service'))
sys.path.insert(0, str(ROOT / 'tools'))
import build_wheel_gate as builder
import wheel_gate_guard as guard


# The driver and the downstream DSO are separate translation units. The C++
# compiler generates the member-call ABI and the driver's PLT relocation.
CONNECTION = r'''
#include <memory>
#include <string>
#include <vsomeip/message.hpp>
#include <vsomeip/payload.hpp>
namespace CommonAPI { namespace SomeIP {
struct Connection {
    const std::shared_ptr<vsomeip::message> *expected = nullptr;
    unsigned calls = 0;
    std::string forwarded;
    void handleProxyReceive(const std::shared_ptr<vsomeip::message> &);
};
}}
'''

DOWNSTREAM = r'''
#include "connection.hpp"
#include <cstdlib>
void CommonAPI::SomeIP::Connection::handleProxyReceive(const std::shared_ptr<vsomeip::message> &msg) {
    if (&msg != expected) std::abort();
    ++calls;
    if (!msg) { forwarded = "nullmsg"; return; }
    auto p = msg->get_payload();
    if (!p) { forwarded = "nullpl"; return; }
    auto size = p->get_length();
    if (!size) { forwarded = "-"; return; }
    auto bytes = p->get_data();
    if (!bytes) { forwarded = "nodata"; return; }
    const char *hex = "0123456789abcdef";
    forwarded.clear();
    for (unsigned i = 0; i < size; ++i) {
        forwarded += hex[bytes[i] >> 4];
        forwarded += hex[bytes[i] & 15];
    }
}
'''

DRIVER = r'''
#include "connection.hpp"
#include <cstdlib>
#include <iostream>
#include <sstream>
#include <stdexcept>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>
using namespace vsomeip;

// Only the timing-boundary test fixes these two clocks in its own child.
long long mono_ns = -1, real_ns = -1;
extern "C" int clock_gettime(clockid_t clock, timespec *out) noexcept {
    long long ns = clock == CLOCK_MONOTONIC ? mono_ns : clock == CLOCK_REALTIME ? real_ns : -1;
    if (ns < 0) return syscall(SYS_clock_gettime, clock, out);
    out->tv_sec = ns / 1000000000;
    out->tv_nsec = ns % 1000000000;
    return 0;
}

class Body final : public payload {
public:
    std::vector<byte_t> bytes;
    unsigned writes = 0;
    bool no_data = false, fail_set = false;
    bool serialize(serializer *) const override { return false; }
    bool deserialize(deserializer *) override { return false; }
    bool operator==(const payload &rhs) override { return this == &rhs; }
    const byte_t *get_data() const override { return no_data ? nullptr : bytes.data(); }
    byte_t *get_data() override { return no_data ? nullptr : bytes.data(); }
    length_t get_length() const override { return bytes.size(); }
    void set_capacity(length_t n) override { bytes.reserve(n); }
    void set_data(const byte_t *p, length_t n) override {
        if (fail_set) throw std::runtime_error("fixture setter");
        ++writes; bytes.assign(p, p + n);
    }
    void set_data(const std::vector<byte_t> &v) override { ++writes; bytes = v; }
    void set_data(std::vector<byte_t> &&v) override { ++writes; bytes = std::move(v); }
};

class Packet final : public message {
public:
    service_t svc{};
    instance_t inst{};
    method_t event{};
    message_type_e type{};
    return_code_e rc{};
    std::shared_ptr<payload> body;
    bool serialize(serializer *) const override { return false; }
    bool deserialize(deserializer *) override { return false; }
    message_t get_message() const override { return (uint32_t(svc) << 16) | event; }
    void set_message(message_t id) override { svc = id >> 16; event = uint16_t(id); }
    service_t get_service() const override { return svc; }
    void set_service(service_t v) override { svc = v; }
    instance_t get_instance() const override { return inst; }
    void set_instance(instance_t v) override { inst = v; }
    method_t get_method() const override { return event; }
    void set_method(method_t v) override { event = v; }
    length_t get_length() const override { return body ? body->get_length() + 8 : 8; }
    request_t get_request() const override { return 0; }
    client_t get_client() const override { return 0; }
    void set_client(client_t) override {}
    session_t get_session() const override { return 0; }
    void set_session(session_t) override {}
    protocol_version_t get_protocol_version() const override { return 1; }
    interface_version_t get_interface_version() const override { return 1; }
    void set_interface_version(interface_version_t) override {}
    message_type_e get_message_type() const override { return type; }
    void set_message_type(message_type_e v) override { type = v; }
    return_code_e get_return_code() const override { return rc; }
    void set_return_code(return_code_e v) override { rc = v; }
    bool is_reliable() const override { return true; }
    void set_reliable(bool) override {}
    bool is_initial() const override { return false; }
    void set_initial(bool) override {}
    bool is_valid_crc() const override { return true; }
    void set_is_valid_crc(bool) override {}
    std::shared_ptr<payload> get_payload() const override { return body; }
    void set_payload(std::shared_ptr<payload> v) override { body = v; }
};

int main() {
    std::string line;
    while (std::getline(std::cin, line)) {
        std::istringstream fields(line);
        if (line == "preload") {
            const char *value = std::getenv("LD_PRELOAD");
            std::cout << (value ? value : "(unset)") << std::endl;
            continue;
        }
        if (line.compare(0, 5, "exec ") == 0) {
            const char *exe = line.c_str() + 5;
            execl(exe, exe, nullptr);
            return 4;
        }
        if (line.compare(0, 6, "clock ") == 0) {
            std::string cmd;
            fields >> cmd >> mono_ns >> real_ns;
            std::cout << "ok" << std::endl;
            continue;
        }
        unsigned service, instance, event, type, rc;
        std::string hex;
        if (!(fields >> service >> instance >> event >> type >> rc >> hex)) return 2;
        auto body = std::make_shared<Body>();
        auto packet = std::make_shared<Packet>();
        packet->svc = service; packet->inst = instance; packet->event = event;
        packet->type = message_type_e(type); packet->rc = return_code_e(rc);
        packet->body = body;
        if (hex == "nodata") { body->no_data = true; body->bytes.push_back(128); }
        else if (hex == "throws") { body->fail_set = true; body->bytes.push_back(128); }
        else if (hex == "nullpl") packet->body.reset();
        else if (hex != "nullmsg" && hex != "-") {
            for (size_t i = 0; i < hex.size(); i += 2)
                body->bytes.push_back(std::stoul(hex.substr(i, 2), nullptr, 16));
        }
        std::shared_ptr<message> msg = hex == "nullmsg" ? nullptr : packet;
        CommonAPI::SomeIP::Connection connection;
        connection.expected = &msg;
        connection.handleProxyReceive(msg);
        if (connection.calls != 1) return 3;
        std::cout << connection.forwarded << ' ' << body->writes << std::endl;
    }
    return 0;
}
'''


def setUpModule():
    global work, marker, upstream_marker, hmi, gui, ours, wrong_owner, original, provider, no_abi, local_loader
    temporary = tempfile.TemporaryDirectory(prefix='yamusic-wheel-test-')
    unittest.addModuleCleanup(temporary.cleanup)
    work = Path(temporary.name)
    marker, upstream_marker = work / 'wheel-gate', work / 'inputgate'
    hmi, gui = work / 'HmiMain3D', work / 'GuiApp'
    ours, wrong_owner = work / 'yamusic-wheel-gate.so', work / 'wrong-owner.so'
    original = work / 'mgu-inputgate.so'
    provider, no_abi = work / 'libCommonAPI-SomeIP.so.3.1.12', work / 'unknown'
    cxx, env = builder.toolchain(builder.sysroot_path(), builder.compat_headers())

    def compile(*flags):
        subprocess.run(cxx + list(map(str, flags)), cwd=work, env=env, check=True)

    (work / 'connection.hpp').write_text(CONNECTION)
    (work / 'provider.cpp').write_text(DOWNSTREAM)
    compile('-shared', '-fPIC', 'provider.cpp', '-Wl,-soname,' + provider.name, '-o', provider)
    (work / 'driver.cpp').write_text(DRIVER)
    # The unpacked GCC dev package symlinks libgcc_s.so.1 to the host runtime.
    # The fixture executable runs on that host. Its own references must resolve
    # at link time; the host loader resolves its shared libraries' dependencies.
    compile('driver.cpp', provider, '-Wl,-rpath,$ORIGIN', '-Wl,--export-dynamic',
            '-Wl,--allow-shlib-undefined', '-o', hmi)
    shutil.copy2(hmi, gui)  # different executable inode, same ABI
    # No startup dependency: load the same driver and its CommonAPI dependency
    # privately. RTLD_NEXT in a global interposer cannot see this group.
    compile('-fPIC', '-shared', '-Dmain=driver_main', 'driver.cpp', provider, '-Wl,-rpath,$ORIGIN',
            '-o', work / 'private.so')
    (work / 'local.cpp').write_text(r'''
#include <dlfcn.h>
int main(int argc, char **argv) {
    if (argc != 2) return 5;
    auto plugin = dlopen(argv[1], RTLD_LOCAL | RTLD_NOW);
    if (!plugin) return 6;
    auto entry = reinterpret_cast<int (*)()>(dlsym(plugin, "_Z11driver_mainv"));
    return entry ? entry() : 7;
}
''')
    local_loader = work / 'private-gui'
    compile('local.cpp', '-ldl', '-o', local_loader, '-Wl,--allow-shlib-undefined')
    no_abi.mkdir()
    # A mere string match or UND reference would incorrectly accept this DSO.
    (work / 'unknown.cpp').write_text('extern "C" void ' + builder.SYMBOL + '();\n'
                                      'extern "C" void other() { ' + builder.SYMBOL + '(); }\n')
    compile('-shared', '-fPIC', 'unknown.cpp', '-Wl,-soname,' + provider.name, '-o', no_abi / provider.name)
    for library, uid in ((ours, os.getuid()), (wrong_owner, os.getuid() + 1)):
        compile('-shared', '-fPIC', '-O2', '-DWHEEL_GATE_HOST_TEST',
                '-DWHEEL_GATE_TEST_MARKER="' + str(marker) + '"', '-DWHEEL_GATE_TEST_HMI="' + str(hmi) + '"',
                '-DWHEEL_GATE_TEST_UID=' + str(uid), builder.SOURCE, '-pthread', '-ldl', '-o', library)
    source = Path(os.environ.get('WHEEL_GATE_UPSTREAM', ROOT.parent /
                  'analysis/vk-034-inputgate-upstream/kit_renderd_inputgate_mgu-inputgate.cpp')).read_text()
    # Isolate the upstream's marker and abstract datagram name. Its two hooks,
    # virtual calls, event filter and RTLD_NEXT resolution are the original code.
    source = source.replace('"/run/mgu-renderd/inputgate"', '"' + str(upstream_marker) + '"')
    source = source.replace('mgu-renderd-ccu', work.name)
    (work / 'inputgate.cpp').write_text(source)
    compile('-shared', '-fPIC', '-O2', 'inputgate.cpp', '-ldl', '-o', original)


# Deliberately synthetic addresses. Production gets both notifier IDs from the lease.
SVC, INSTANCE, STEPS, PRESS = 0xbe13, 5, 0x8103, 0x818a


def lease(magic=b'YMWH', version=1, service=SVC, instance=INSTANCE, steps=STEPS, press=PRESS, r16=0, r32=0):
    return struct.pack('<4s6HI', magic, version, service, instance, steps, press, r16, r32)


def publish(data=None, mode=0o644, stamp=None):
    temp = work / 'lease.new'
    temp.write_bytes(lease() if data is None else data)
    temp.chmod(mode)
    if stamp is not None:
        os.utime(temp, ns=(stamp, stamp))
    os.replace(temp, marker)


class Child:
    def __init__(self, command, preloads):
        env = {'LC_ALL': 'C', 'LD_PRELOAD': ':'.join(map(str, preloads))}
        argv = command if isinstance(command, list) else [command]
        self.process = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                        env=env, text=True)

    def line(self, line):
        self.process.stdin.write(line + '\n')
        self.process.stdin.flush()
        if not select.select([self.process.stdout], [], [], 3)[0]:
            raise AssertionError('HMI fixture did not forward the call')
        reply = self.process.stdout.readline().strip()
        if not reply:
            raise AssertionError('HMI fixture exited during the call')
        return reply

    def event(self, data, service=SVC, instance=INSTANCE, event=STEPS, kind=2, rc=0):
        return self.line('{} {} {} {} {} {}'.format(service, instance, event, kind, rc, data))

    def close(self):
        self.process.stdin.close()
        try:
            code = self.process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()
            raise
        finally:
            self.process.stdout.close()
        if code:
            raise AssertionError('HMI fixture exited with code {}'.format(code))


class Interposition(unittest.TestCase):
    def setUp(self):
        for path in (marker, upstream_marker):
            guard.remove(path)

    def child(self, command=None, preloads=None):
        child = Child(command or hmi, [original, ours] if preloads is None else preloads)
        self.addCleanup(child.close)
        return child

    def test_known_values_and_opaque_prefix(self):
        publish()
        child = self.child()
        for event, neutral, allowed in ((STEPS, 127, (126, 127, 128, 255)), (PRESS, 0, (0, 1, 3))):
            for prefix in ('', 'a6'):
                for value in allowed:
                    with self.subTest(event=event, value=value, prefix=prefix):
                        self.assertEqual(child.event(prefix + format(value, '02x'), event=event),
                                         prefix + format(neutral, '02x') + ' ' + str(int(value != neutral)))

    def test_other_addresses_message_types_and_payloads(self):
        publish()
        child = self.child()
        for fields in ({'service': SVC + 1}, {'instance': INSTANCE + 1}, {'kind': 0},
                       {'kind': 0x80}, {'kind': 0x42}, {'rc': 1}, {'service': 0xb508, 'event': 0x8002}):
            self.assertEqual(child.event('80', **fields), '80 0', fields)
        for event in (0x8110, 0x8111, 0x8112, 0x0103):  # other notifiers and a getter
            self.assertEqual(child.event('01', event=event), '01 0')
        for data in ('-', 'a6a580', 'abcd7880', '0086', '01', '00', 'nullmsg', 'nullpl', 'nodata'):
            self.assertEqual(child.event(data), data + ' 0', data)
        self.assertEqual(child.event('02', event=PRESS), '02 0')
        self.assertEqual(child.event('a6ff', event=PRESS), 'a6ff 0')
        self.assertEqual(child.event('throws'), '80 0')

    def test_reference_inputgate_then_wheel_then_original(self):
        child = self.child()
        self.assertEqual(child.event('80'), '80 0')
        ccu = dict(service=0xb508, instance=1, event=0x8002)
        self.assertEqual(child.event('787fff0102', **ccu), '787fff0102 0')
        upstream_marker.write_text('press')
        publish()
        time.sleep(.06)  # reference inputgate has its own 50 ms cache
        self.assertEqual(child.event('787fff0102', **ccu), '787fff0002 1')
        self.assertEqual(child.event('a680'), 'a67f 1')
        marker.unlink()
        time.sleep(.025)
        self.assertEqual(child.event('a680'), 'a680 0')
        self.assertEqual(child.event('787fff0102', **ccu), '787fff0002 1')

    def test_stale_future_wrong_uid_and_inherited_gui(self):
        child = self.child()
        for age in (900_000_000, -2_000_000_000):
            publish(stamp=time.time_ns() - age)
            time.sleep(.025)
            self.assertEqual(child.event('80'), '80 0')
        publish()
        self.assertEqual(self.child(preloads=[wrong_owner]).event('80'), '80 0')
        self.assertEqual(self.child(gui).event('80'), '80 0')
        # Also load the actual unmodified release ELF on the host.
        self.assertEqual(self.child(preloads=[original, builder.OUTPUT]).event('80'), '80 0')

    def test_gui_exec_inherits_only_existing_preloads(self):
        publish()
        child = self.child()
        self.assertEqual(child.event('80'), '7f 1')
        self.assertEqual(child.line('preload'), str(original))
        child.process.stdin.write('exec ' + str(gui) + '\n');child.process.stdin.flush()
        end = time.monotonic() + 3
        while not os.path.samefile(Path('/proc') / str(child.process.pid) / 'exe', gui):
            if time.monotonic() >= end: self.fail('fixture did not exec the GUI')
            time.sleep(.005)
        self.assertEqual(child.line('preload'), str(original))
        self.assertEqual(child.event('80'), '80 0')
        maps = (Path('/proc') / str(child.process.pid) / 'maps').read_text()
        self.assertNotIn(str(ours), maps)
        self.assertIn(str(original), maps)
        self.assertEqual(self.child(preloads=[ours]).line('preload'), '(unset)')

    def test_private_provider_is_passed_through_without_filtering(self):
        publish()
        child = self.child([local_loader, work / 'private.so'], preloads=[original, ours])
        self.assertEqual(child.event('a680'), 'a680 0')

    def test_permissions_inode_type_size_and_protocol(self):
        for mode in (0o600, 0o664, 0o646, 0o777):
            publish(mode=mode)
            self.assertEqual(self.child().event('80'), '80 0', oct(mode))
        for data in (b'', lease()[:-1], lease() + b'!', lease(magic=b'FAKE'), lease(version=2),
                     lease(r16=1), lease(r32=0x10000), lease(press=STEPS), lease(press=3),
                     lease(steps=0xffff), lease(instance=0xffff), lease(service=0)):
            publish(data)
            self.assertEqual(self.child().event('80'), '80 0', data)
        publish(lease(service=0xb508))
        self.assertEqual(self.child().event('80', service=0xb508), '80 0')
        target = work / 'renamed-marker'
        marker.rename(target)
        target.write_bytes(lease())
        marker.symlink_to(target)
        self.assertEqual(self.child().event('80'), '80 0')
        marker.unlink()
        os.mkfifo(marker, 0o644)
        self.assertEqual(self.child().event('80'), '80 0')

    def test_exact_expiry_poll_throttle_and_atomic_id_replacement(self):
        stamp = time.time_ns()
        publish(stamp=stamp)
        child = self.child(preloads=[ours])

        def clock(mono, since):
            self.assertEqual(child.line('clock {} {}'.format(1_000_000_000 + mono, stamp + since)), 'ok')

        clock(0, 690_000_000)
        self.assertEqual(child.event('80'), '7f 1')
        clock(9_999_999, 699_999_999)
        self.assertEqual(child.event('80'), '7f 1')
        clock(10_000_000, 700_000_000)
        self.assertEqual(child.event('80'), '80 0')
        publish(lease(steps=STEPS + 1), stamp=stamp + 705_000_000)
        clock(19_999_999, 709_999_999)
        self.assertEqual(child.event('80', event=STEPS + 1), '80 0')
        clock(20_000_000, 710_000_000)
        self.assertEqual(child.event('80', event=STEPS + 1), '7f 1')
        self.assertEqual(child.event('80'), '80 0')
        clock(21_000_000, 704_999_999)  # realtime moved behind the cached mtime
        self.assertEqual(child.event('80', event=STEPS + 1), '80 0')


class BootGuard(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(dir=work, prefix='guard-')
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name)
        self.foreign = self.base / 'mgu-inputgate.env'
        self.own = self.base / 'yamusic-wheel-gate.env'
        self.state = self.base / 'state/wheel-gate-boot.json'
        self.proc = self.base / 'proc'
        (self.proc / 'sys/kernel/random').mkdir(parents=True)
        self.new_boot()
        self.control = self.base / 'systemctl'
        self.control.write_text('#!' + sys.executable + '\n' + '''
from pathlib import Path
import sys
base = Path(__file__).parent
if sys.argv[1:] == ['show-environment']:
    print((base / 'manager').read_text(), end='')
elif sys.argv[1:3] == ['show', 'hmi.service']:
    name = 'health' if 'ActiveState' in sys.argv else 'environment'
    print((base / name).read_text(), end='')
else:
    sys.exit(17)
''')
        self.control.chmod(0o755)
        (self.base / 'manager').write_text('LANG=C\n')
        (self.base / 'health').write_text('ActiveState=inactive\nMainPID=0\n')
        self.foreign.write_text('LD_PRELOAD=' + str(original) + '\n')
        self.config()
        self.argv = ['--state', str(self.state), '--env-file', str(self.own), '--proc', str(self.proc),
                     '--systemctl', str(self.control), '--library', str(ours), '--hmi', str(hmi)]

    def new_boot(self):
        (self.proc / 'sys/kernel/random/boot_id').write_text(str(uuid.uuid4()) + '\n')

    def config(self, env='', files=None, **fields):
        if files is None:
            files = [(self.foreign, 'yes'), (self.own, 'yes')]
        values = dict(LoadState='loaded', Environment=env, PassEnvironment='', UnsetEnvironment='')
        values.update(fields)
        lines = [key + '=' + value for key, value in values.items()]
        lines += ['EnvironmentFile={} (ignore_errors={})'.format(path, optional) for path, optional in files]
        (self.base / 'environment').write_text('\n'.join(lines) + '\n')

    def run_guard(self, action):
        return guard.run(guard.options([action] + self.argv))

    def count(self):
        return json.loads(self.state.read_text())['strikes']

    def test_cli_and_preload_order_files_modes_and_idempotence(self):
        self.config(env='OTHER=yes LD_PRELOAD=/lib/base.so:/lib/render.so')
        # The installed inputgate's guard has included the unit preloads.
        foreign_text = ' # upstream\nFLAG="one two"\nLD_PRELOAD="/lib/base.so /lib/render.so:' + str(original) + '"\n'
        self.foreign.write_text(foreign_text)
        before = self.foreign.stat()
        result = subprocess.run([sys.executable, '-B', str(ROOT / 'service/wheel_gate_guard.py'),
                                 'boot'] + self.argv, text=True, capture_output=True, check=True)
        self.assertIn('armed', result.stdout)
        self.assertEqual(self.own.read_text(), 'LD_PRELOAD=/lib/base.so:/lib/render.so:{}:{}\n'.format(original, ours))
        self.assertEqual(self.foreign.read_text(), foreign_text)
        self.assertEqual((before.st_ino, before.st_mtime_ns),
                         (self.foreign.stat().st_ino, self.foreign.stat().st_mtime_ns))
        for file in (self.own, self.state):
            self.assertEqual(stat.S_IMODE(file.stat().st_mode), 0o600)
        self.assertIn('armed', self.run_guard('boot'))
        self.assertEqual(self.count(), 1)

    def test_effective_unit_and_manager_order_and_explicit_file_reset(self):
        self.config(env='"LD_PRELOAD=lib1.so lib2.so" FLAG=x')
        self.foreign.write_text('FLAG=on\n')
        self.run_guard('boot')
        self.assertEqual(self.own.read_text(), 'LD_PRELOAD=lib1.so:lib2.so:' + str(ours) + '\n')
        self.foreign.write_text('LD_PRELOAD=old.so\nLD_PRELOAD=\n')
        self.run_guard('boot')
        self.assertEqual(self.own.read_text(), 'LD_PRELOAD=' + str(ours) + '\n')
        self.config(files=[(self.own, 'yes')])
        (self.base / 'manager').write_text('LD_PRELOAD=/lib/a.so:/lib/b.so\n')
        self.run_guard('boot')
        self.assertEqual(self.own.read_text(), 'LD_PRELOAD=/lib/a.so:/lib/b.so:' + str(ours) + '\n')

    def test_unknown_or_racing_configuration_withdraws_stale_file(self):
        special = self.base / 'never-created'
        for env, files, text in (
                ('[unprintable]', None, ''),
                ('LD_PRELOAD=a.so b.so', None, ''),
                ('', [(self.own, 'yes'), (self.foreign, 'yes')], ''),
                ('', [(self.own, 'no')], ''),
                ('', [(self.foreign, 'yes')], ''),
                ('', [(self.base / '*.env', 'yes'), (self.own, 'yes')], ''),
                ('', [(self.base / 'missing', 'yes'), (self.own, 'yes')], ''),
                ('', None, 'OTHER="continued\nLD_PRELOAD=danger.so\n"\n'),
                ('', None, 'LD_PRELOAD=a.so\\\nb.so\n'),
                ('', None, 'LD_PRELOAD=$(touch ' + str(special) + ')\n')):
            with self.subTest(env=env, files=files, content=text):
                self.config(env=env, files=files)
                self.foreign.write_text(text)
                self.own.write_text('previous wheel preload\n')
                self.run_guard('boot')
                self.assertFalse(self.own.exists())
                self.assertFalse(self.state.exists())
                self.assertEqual(self.foreign.read_text(), text)
        self.assertFalse(special.exists())
        for fields in ({'LoadState': 'not-found'}, {'PassEnvironment': 'LD_PRELOAD'},
                       {'UnsetEnvironment': 'LD_PRELOAD'}):
            self.config(**fields)
            self.run_guard('boot')
            self.assertFalse(self.own.exists())
        self.control.unlink()
        self.own.write_text('previous wheel preload\n')
        self.run_guard('boot')
        self.assertFalse(self.own.exists())

    def test_requires_real_export_of_hmi_dependency(self):
        self.assertTrue(guard.exports_hook(provider))
        self.assertTrue(guard.exports_hook(builder.OUTPUT))
        self.assertIn(builder.SYMBOL.encode(), (no_abi / provider.name).read_bytes())
        self.assertFalse(guard.exports_hook(no_abi / provider.name))
        self.foreign.write_text('LD_LIBRARY_PATH=' + str(no_abi) + '\nLD_PRELOAD=' + str(original) + '\n')
        self.assertIn('CommonAPI', self.run_guard('boot'))
        self.assertFalse(self.own.exists())
        self.assertFalse(self.state.exists())
        self.foreign.write_text('LD_PRELOAD=' + str(original) + '\n')
        self.argv += ['--hmi', '/bin/true']  # unrelated real ELF, even though the fixture DSO exists
        self.assertIn('CommonAPI', self.run_guard('boot'))
        self.assertFalse(self.own.exists())

    def test_two_distinct_unhealthy_boots_latch_and_explicit_reset(self):
        with mock.patch.object(guard, 'time', mock.Mock(sleep=mock.Mock())) as guard_clock:
            for strikes in (1, 2):
                self.new_boot()
                self.assertIn('armed', self.run_guard('boot'))
                self.assertTrue(self.own.exists())
                self.run_guard('boot')
                self.assertEqual(self.count(), strikes)
                self.assertIn('failed', self.run_guard('check'))
                self.assertFalse(self.own.exists())
                self.assertEqual(self.count(), strikes)
                self.run_guard('boot')  # same failed attempt cannot re-arm
                self.assertFalse(self.own.exists())
            self.assertEqual(guard_clock.sleep.call_args_list, [mock.call(90), mock.call(90)])
        self.new_boot()
        self.assertIn('disabled', self.run_guard('boot'))
        self.assertFalse(self.own.exists())
        self.assertEqual(self.count(), 2)
        self.run_guard('reset')
        self.assertFalse(self.state.exists())
        self.assertIn('armed', self.run_guard('boot'))
        self.assertEqual(self.count(), 1)

    def test_boots_without_a_check_count_and_corrupt_state_is_not_rearmed(self):
        for _ in range(2):
            self.new_boot()
            self.assertIn('armed', self.run_guard('boot'))
        self.new_boot()
        self.run_guard('boot')
        self.assertFalse(self.own.exists())
        for damaged in ('{', '[]', '{"strikes":0}', '{"boot_id":"?", "strikes":0,"failed":false}'):
            self.state.write_text(damaged)
            self.run_guard('boot')
            self.assertFalse(self.own.exists())
            self.assertEqual(self.state.read_text(), damaged)

    def launch_for_check(self, command, libraries):
        child = Child(command, libraries)
        self.addCleanup(child.close)
        self.assertEqual(child.event('00', event=0x8000), '00 0')
        pid = str(child.process.pid)
        actual = Path('/proc') / pid
        (self.proc / pid).symlink_to(actual, target_is_directory=True)
        (self.base / 'health').write_text('ActiveState=active\nMainPID=' + pid + '\n')
        start = int((actual / 'stat').read_text().rpartition(')')[2].split()[19]) / os.sysconf('SC_CLK_TCK')
        (self.proc / 'uptime').write_text(str(start + 95) + ' 0\n')
        return start

    def test_health_resets_strikes_using_actual_child_exe_and_executable_mapping(self):
        self.assertIn('armed', self.run_guard('boot'))
        libraries = self.own.read_text().strip().split('=', 1)[1].split(':')
        self.assertEqual(libraries, list(map(str, [original, ours])))
        self.launch_for_check(hmi, libraries)
        with mock.patch.object(guard, 'time', mock.Mock(sleep=mock.Mock())) as guard_clock:
            self.assertIn('healthy', self.run_guard('check'))
            guard_clock.sleep.assert_called_once_with(90)
        self.assertEqual(self.count(), 0)
        self.new_boot()
        self.run_guard('boot')
        self.assertEqual(self.count(), 1)

    def test_inactive_restarted_other_exe_and_similarly_named_library_do_not_confirm(self):
        decoy = self.base / ours.name
        shutil.copy2(ours, decoy)
        for binary, libs, bad_age, inactive in (
                (hmi, [original], False, False), (hmi, [decoy], False, False),
                (gui, [ours], False, False), (hmi, [ours], True, False), (hmi, [ours], False, True)):
            with self.subTest(binary=binary, libs=libs, young=bad_age, inactive=inactive):
                self.run_guard('reset')
                self.run_guard('boot')
                start = self.launch_for_check(binary, libs)
                if bad_age:
                    (self.proc / 'uptime').write_text(str(start + 2) + ' 0\n')
                if inactive:
                    health = self.base / 'health'
                    health.write_text(health.read_text().replace('=active', '=inactive'))
                with mock.patch.object(guard, 'time', mock.Mock(sleep=mock.Mock())):
                    self.assertIn('failed', self.run_guard('check'))
                self.assertEqual(self.count(), 1)
                self.assertFalse(self.own.exists())


if __name__ == '__main__':
    unittest.main()
