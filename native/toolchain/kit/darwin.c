
// Appended to the pinned arm64 runtime. These are the checked x86-64 Linux ABIs
// used by Hum, not a general Linux compatibility layer.
#include <limits.h>
#include <sys/event.h>
#include <sys/select.h>

// Both targets are little-endian with fd 0 in the low bit. Copy through aligned
// locals: std passes byte arrays, not necessarily aligned C structs. Linux sizes
// each bitmap in 64-bit words and has *two* signed 64-bit timeval fields.
_Static_assert(sizeof(fd_set) == 128 && FD_SETSIZE == 1024, "expected Darwin fd_set");
CALL(select, uint32_t nfds, void *readset, void *writeset, void *exceptset, void *timebuf) {
    if (nfds > FD_SETSIZE) return -22;
    void *sets[] = {readset, writeset, exceptset};
    fd_set own[3] = {0};
    size_t size = ((nfds + 63) / 64) * 8;
    for (int i = 0; i < 3; ++i) if (sets[i]) memcpy(&own[i], sets[i], size);
    struct timeval tv;
    int64_t time[2];
    uint64_t start = 0;
    if (timebuf) {
        memcpy(time, timebuf, sizeof time);
        if (time[0] < 0 || time[1] < 0 || time[1] >= 1000000) return -22;
        tv = (struct timeval){.tv_sec = time[0], .tv_usec = (suseconds_t)time[1]};
        start = clock_gettime_nsec_np(CLOCK_MONOTONIC);
    }
    int r = select((int)nfds, readset ? &own[0] : NULL, writeset ? &own[1] : NULL,
                   exceptset ? &own[2] : NULL, timebuf ? &tv : NULL);
    int error = r < 0 ? linux_error(errno) : 0;
    if (r >= 0) for (int i = 0; i < 3; ++i) if (sets[i]) memcpy(sets[i], &own[i], size);
    if (timebuf && (r >= 0 || error == 4)) {
        uint64_t used = (clock_gettime_nsec_np(CLOCK_MONOTONIC) - start) / 1000;
        time[0] -= (int64_t)(used / 1000000);
        time[1] -= (int64_t)(used % 1000000);
        if (time[1] < 0) { --time[0]; time[1] += 1000000; }
        if (!r || time[0] < 0) time[0] = time[1] = 0;
        memcpy(timebuf, time, sizeof time);
    }
    return r < 0 ? -error : r;
}

// io::send_message constructs seven pointer-sized words. Only sends to an
// already-connected peer, without control messages or descriptor passing.
CALL(sendmsg, uint32_t fd, const void *header, uint32_t flags) {
    if (!header) return -14;
    uintptr_t word[7];
    memcpy(word, header, sizeof word);
    if (word[0] || (uint32_t)word[1] || word[4] || word[5]) return -95;
    if (flags & ~(0x40u | 0x4000u)) return -95;
    if (word[3] > IOV_MAX) return -90;
    if (word[3] && !word[2]) return -14;
    struct msghdr msg = {.msg_iov = (struct iovec *)word[2], .msg_iovlen = (int)word[3]};
    int own = (flags & 0x40 ? MSG_DONTWAIT : 0) | (flags & 0x4000 ? MSG_NOSIGNAL : 0);
    ANSWER(sendmsg((int)fd, &msg, own));
}

// Rattle's main runs on a pthread. The original launcher waits in pthread_join;
// if left unmasked, it could take a fatal process-directed signal meant for the
// guest's signalfd. Guest main gets the caller's original mask, not this one.
static const struct { unsigned guest; int host; } hum_signals[] = {
    {1, SIGHUP}, {2, SIGINT}, {3, SIGQUIT}, {10, SIGUSR1}, {12, SIGUSR2},
    {15, SIGTERM}, {28, SIGWINCH}
};
#define HUM_NSIGNALS (sizeof hum_signals / sizeof hum_signals[0])
static sigset_t hum_original_mask;

static void hum_launcher_signals(void) {
    sigset_t mask;
    sigemptyset(&mask);
    for (size_t i = 0; i < HUM_NSIGNALS; ++i) sigaddset(&mask, hum_signals[i].host);
    if (pthread_sigmask(SIG_BLOCK, &mask, &hum_original_mask)) abort();
}
static void hum_guest_signals(void) {
    if (pthread_sigmask(SIG_SETMASK, &hum_original_mask, NULL)) abort();
}

static int hum_signal_mask(const void *from, size_t size, sigset_t *out) {
    if (size != sizeof(uint64_t)) return -22;
    if (!from) return -14;
    uint64_t bits;
    memcpy(&bits, from, sizeof bits);
    sigemptyset(out);
    for (size_t i = 0; i < HUM_NSIGNALS; ++i) {
        uint64_t bit = UINT64_C(1) << (hum_signals[i].guest - 1);
        if (bits & bit) { sigaddset(out, hum_signals[i].host); bits &= ~bit; }
    }
    return bits ? -95 : 0;
}

CALL(rt_sigprocmask_block, uint32_t how, const void *from, uintptr_t old, size_t size) {
    if (how != 0 || old) return -22;
    sigset_t mask;
    int error = hum_signal_mask(from, size, &mask);
    if (error) return error;
    return -linux_error(pthread_sigmask(SIG_BLOCK, &mask, NULL));
}

// A kqueue is itself selectable. A dormant EVFILT_USER marks this *open file
// description*, not its number, so close/dup/reuse need no userspace bookkeeping.
// We deliver the signal number for std::signal::Signals::wait; EVFILT_SIGNAL is
// process-directed only and supplies no siginfo payload. Two active kqueues
// would broadcast instead of competing for signals. Hum needs one subscription;
// reject repeat creation rather than report duplicate signals as separate input.
static atomic_bool hum_subscribed;
static char hum_queue_tag;

CALL(signalfd4, uint32_t fd, const void *from, size_t size, uint32_t flags) {
    if (flags & ~(0x80000u | 0x800u)) return -22;
    if (fd != UINT32_MAX || (flags & 0x800)) return -95;
    sigset_t mask;
    int error = hum_signal_mask(from, size, &mask);
    if (error) return error;
    int q = kqueue();
    if (q < 0) return failure();
    if (fcntl(q, F_SETFD, flags & 0x80000 ? FD_CLOEXEC : 0) < 0) goto fail;
    struct kevent changes[1 + HUM_NSIGNALS];
    EV_SET(&changes[0], (uintptr_t)&hum_queue_tag, EVFILT_USER, EV_ADD | EV_CLEAR, 0, 0, NULL);
    int count = 1;
    for (size_t i = 0; i < HUM_NSIGNALS; ++i) if (sigismember(&mask, hum_signals[i].host)) {
        EV_SET(&changes[count], hum_signals[i].host, EVFILT_SIGNAL, EV_ADD, 0, 0,
               (void *)(uintptr_t)hum_signals[i].guest);
        ++count;
    }
    if (kevent(q, changes, count, NULL, 0, NULL) < 0) goto fail;
    if (atomic_exchange(&hum_subscribed, 1)) { close(q); return -95; }
    return q;
fail:
    error = linux_error(errno);
    close(q);
    return -error;
}

static int64_t hum_read(int fd, void *to, size_t n) {
    ssize_t r = read(fd, to, n);
    if (r >= 0) return r;
    if (errno != ENXIO) return failure();
    struct kevent mark;
    EV_SET(&mark, (uintptr_t)&hum_queue_tag, EVFILT_USER, EV_RECEIPT, 0, 0, NULL);
    const struct timespec zero = {0};
    if (kevent(fd, &mark, 1, &mark, 1, &zero) != 1 || !(mark.flags & EV_ERROR) || mark.data != 0) return -6;
    if (n < 128) return -22;
    if (!to) return -14;
    int fl = fcntl(fd, F_GETFL);
    if (fl < 0) return failure();
    struct kevent events[HUM_NSIGNALS];
    int count = kevent(fd, NULL, 0, events, (int)(n/128 < HUM_NSIGNALS ? n/128 : HUM_NSIGNALS),
                       fl & O_NONBLOCK ? &zero : NULL);
    if (count < 0) return failure();
    if (!count) return -11;
    for (int i = 0; i < count; ++i) {
        if (events[i].flags & EV_ERROR) return -linux_error((int)events[i].data);
        if (events[i].filter != EVFILT_SIGNAL) return -5;
        uint32_t number = (uint32_t)(uintptr_t)events[i].udata;
        char *record = (char *)to + i * 128;
        memset(record, 0, 128);
        memcpy(record, &number, sizeof number);
    }
    return count * 128;
}
