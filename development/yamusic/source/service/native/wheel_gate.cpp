// SPDX-License-Identifier: MIT
// Hook ABI from cauliflowermossgrape's mgu-inputgate (MIT, see THIRD_PARTY_LICENSES).
#include <memory>
#include <string>
#include <vsomeip/message.hpp>
#include <vsomeip/payload.hpp>

#include <atomic>
#include <cstdlib>
#include <cstring>
#include <dlfcn.h>
#include <fcntl.h>
#include <link.h>
#include <mutex>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#define RECEIVE_SYMBOL "_ZN9CommonAPI6SomeIP10Connection18handleProxyReceiveERKSt10shared_ptrIN7vsomeip7messageEE"

namespace {
#ifdef WHEEL_GATE_HOST_TEST
constexpr const char *marker = WHEEL_GATE_TEST_MARKER;
constexpr const char *hmi = WHEEL_GATE_TEST_HMI;
constexpr uid_t owner = WHEEL_GATE_TEST_UID;
#else
constexpr const char *marker = "/run/maga-yamusic-d/wheel-gate";
constexpr const char *hmi = "/usr/bin/HmiMain3D";
constexpr uid_t owner = 0;
#endif

constexpr uint16_t front_ccu = 0xb508;
constexpr long poll_ns = 20000000, lifetime_ns = 700000000;

struct Lease {
    uint16_t service, instance, steps, press;
    timespec mtime;
};

bool same_executable()
{
    struct stat expected, actual;
    return stat(hmi, &expected) == 0 && stat("/proc/self/exe", &actual) == 0 &&
           expected.st_dev == actual.st_dev && expected.st_ino == actual.st_ino;
}

// The guard appends our absolute filename last. Once HmiMain3D is loaded,
// leave its child execs the pre-existing preload list.
__attribute__((constructor)) void limit_to_hmi()
{
    const char *list = std::getenv("LD_PRELOAD");
    Dl_info info{};
    if (!list || !same_executable() || !dladdr(reinterpret_cast<void *>(&limit_to_hmi), &info)) return;
    const char *sep = std::strrchr(list, ':');
    if (std::strcmp(sep ? sep + 1 : list, info.dli_fname) != 0) return;
    if (!sep) {
        unsetenv("LD_PRELOAD");
    } else {
        char *others = strndup(list, sep - list);
        if (others) {
            setenv("LD_PRELOAD", others, 1);
            std::free(others);
        }
    }
}

uint16_t le16(const uint8_t *p)
{
    return uint16_t(p[0]) | (uint16_t(p[1]) << 8);
}

Lease read_lease()
{
    uint8_t b[21];  // also detect trailing data
    int fd = open(marker, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
    if (fd < 0) return {};
    struct stat st;
    bool ok = fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && st.st_uid == owner &&
              (st.st_mode & 07777) == 0644 && st.st_size == 20 && read(fd, b, sizeof b) == 20;
    close(fd);
    if (!ok || std::memcmp(b, "YMWH", 4) || le16(b + 4) != 1 ||
        le16(b + 14) || le16(b + 16) || le16(b + 18)) return {};
    Lease lease{le16(b + 6), le16(b + 8), le16(b + 10), le16(b + 12), st.st_mtim};
    if (!lease.service || lease.service == 0xffff || lease.service == front_ccu ||
        !lease.instance || lease.instance == 0xffff || lease.steps == lease.press ||
        lease.steps < 0x8000 || lease.steps == 0xffff ||
        lease.press < 0x8000 || lease.press == 0xffff) return {};
    return lease;
}

Lease current_lease()
{
    // All receiver threads see one snapshot of the IDs and the inode's timestamp.
    static std::mutex mutex;
    static int64_t next_poll = 0;
    static Lease cached{};
    std::lock_guard<std::mutex> lock(mutex);
    timespec now;
    if (clock_gettime(CLOCK_MONOTONIC, &now) != 0) return {};
    int64_t mono = int64_t(now.tv_sec) * 1000000000 + now.tv_nsec;
    if (mono >= next_poll) {
        next_poll = mono + poll_ns;
        cached = read_lease();
    }
    // Never extend the realtime expiry to the next poll, even for a cache hit.
    if (!cached.service || clock_gettime(CLOCK_REALTIME, &now) != 0) return {};
    if (cached.mtime.tv_sec != now.tv_sec && cached.mtime.tv_sec != now.tv_sec - 1) return {};
    long age = (now.tv_sec - cached.mtime.tv_sec) * 1000000000L + now.tv_nsec - cached.mtime.tv_nsec;
    return age >= 0 && age < lifetime_ns ? cached : Lease{};
}

using Message = std::shared_ptr<vsomeip::message>;
using Receive = void (*)(void *, const Message &);

// An unexpected local dlopen scope can hide the real implementation from
// RTLD_NEXT. Only forward in that case. Pin an already loaded provider and
// verify the symbol belongs to that object before handing it the untouched call.
struct Provider {
    void *handle;
    Receive receive;
};
struct LibraryPin {
    void *handle;
    ~LibraryPin() { dlclose(handle); }
};

int find_local_provider(dl_phdr_info *object, size_t, void *out)
{
    const char *path = object->dlpi_name;
    const char *slash = std::strrchr(path, '/');
    const char *name = slash ? slash + 1 : path;
    constexpr char family[] = "libCommonAPI-SomeIP.so";
    if (std::strncmp(name, family, sizeof(family) - 1) ||
        (name[sizeof(family) - 1] && name[sizeof(family) - 1] != '.')) return 0;
    void *handle = dlopen(path, RTLD_NOLOAD | RTLD_LAZY);
    if (!handle) return 0;
    void *entry = dlsym(handle, RECEIVE_SYMBOL);
    Dl_info owner{};
    if (entry && dladdr(entry, &owner) && owner.dli_fbase == reinterpret_cast<void *>(object->dlpi_addr)) {
        *static_cast<Provider *>(out) = {handle, reinterpret_cast<Receive>(entry)};
        return 1;
    }
    dlclose(handle);
    return 0;
}

void filter(const Message &msg)
{
    // A helper exec'd by the HMI may inherit its environment.
    static const bool in_hmi = same_executable();
    if (!in_hmi || !msg) return;
    Lease lease = current_lease();
    if (!lease.service || msg->get_service() != lease.service || msg->get_instance() != lease.instance ||
        msg->get_message_type() != vsomeip::message_type_e::MT_NOTIFICATION ||
        msg->get_return_code() != vsomeip::return_code_e::E_OK) return;
    auto event = msg->get_method();
    if (event != lease.steps && event != lease.press) return;
    auto payload = msg->get_payload();
    if (!payload) return;
    auto size = payload->get_length();
    if (size != 1 && size != 2) return;
    auto data = payload->get_data();
    if (!data) return;

    uint8_t value = data[size - 1];
    // Already-neutral values need no setter call. Byte zero of a pair is opaque.
    uint8_t neutral;
    if (event == lease.steps) {
        if (value != 126 && value != 128 && value != 255) return;
        neutral = 127;
    } else {
        if (value != 1 && value != 3) return;
        neutral = 0;
    }
    uint8_t bytes[2];
    std::memcpy(bytes, data, size);
    bytes[size - 1] = neutral;
    payload->set_data(bytes, size);
}
}  // namespace

extern "C" __attribute__((visibility("default")))
void wheel_receive(void *self, const Message &msg) asm(RECEIVE_SYMBOL);

void wheel_receive(void *self, const Message &msg)
{
    static std::atomic<Receive> next{nullptr};
    Receive receive = next.load(std::memory_order_relaxed);
    if (!receive) {
        receive = reinterpret_cast<Receive>(dlsym(RTLD_NEXT, RECEIVE_SYMBOL));
        if (!receive) {
            Provider local{};
            dl_iterate_phdr(find_local_provider, &local);
            if (local.receive) {
                LibraryPin pin{local.handle};
                local.receive(self, msg);
            }
            return;
        }
        next.store(receive, std::memory_order_relaxed);
    }
    try { filter(msg); } catch (...) { /* pass through on a vsomeip error */ }
    receive(self, msg);
}
