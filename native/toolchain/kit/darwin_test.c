// Link with the kit's assembled runtime.c. Run as its guest, on the real launcher thread path.
#include <assert.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/event.h>
#include <sys/socket.h>
#include <sys/uio.h>
#include <unistd.h>

extern int64_t rattle_sys_select(uint32_t, void *, void *, void *, void *);
extern int64_t rattle_sys_sendmsg(uint32_t, const void *, uint32_t);
extern int64_t rattle_sys_rt_sigprocmask_block(uint32_t, const void *, uintptr_t, size_t);
extern int64_t rattle_sys_signalfd4(uint32_t, const void *, size_t, uint32_t);
extern int64_t rattle_sys_read(int64_t, void *, size_t);

static void select_and_send(void) {
    int fd[2];
    assert(socketpair(AF_UNIX, SOCK_STREAM, 0, fd) == 0);
    struct iovec vec[] = {{"abc", 3}, {"de", 2}};
    uintptr_t header[] = {0, 0, (uintptr_t)vec, 2, 0, 0, 0};
    assert(rattle_sys_sendmsg(fd[0], header, 0x4040) == 5);
    // Both byte arrays can be unaligned; a Darwin timeval has a 32-bit usec field.
    unsigned char bits[129] = {0}, timebuf[17];
    int64_t timeout[2] = {2, 123456};
    memcpy(timebuf + 1, timeout, 16);
    bits[1 + fd[1]/8] |= 1u << (fd[1]%8);
    bits[1 + fd[0]/8] |= 1u << (fd[0]%8);
    assert(rattle_sys_select(1024, bits + 1, NULL, NULL, timebuf + 1) == 1);
    assert(bits[1 + fd[1]/8] & (1u << (fd[1]%8)));
    assert(!(bits[1 + fd[0]/8] & (1u << (fd[0]%8))));
    char data[5];
    assert(rattle_sys_read(fd[1], data, 5) == 5 && !memcmp(data, "abcde", 5));
    timeout[0] = 0; timeout[1] = 1000;
    assert(rattle_sys_select(1024, bits + 1, NULL, NULL, timeout) == 0);
    assert(timeout[0] == 0 && timeout[1] == 0 && bits[1 + fd[1]/8] == 0);
    timeout[1] = INT64_C(1) << 32;
    assert(rattle_sys_select(0, NULL, NULL, NULL, timeout) == -22);
    assert(rattle_sys_select(1025, NULL, NULL, NULL, NULL) == -22);
    header[5] = 1; // Never forward ancillary data or file descriptors.
    assert(rattle_sys_sendmsg(fd[0], header, 0) == -95);
    header[5] = 0;
    assert(rattle_sys_sendmsg(fd[0], header, 0x80000000u) == -95);
    header[3] = 1025;
    assert(rattle_sys_sendmsg(fd[0], header, 0) == -90);
    header[3] = 2;
    close(fd[1]);
    assert(rattle_sys_sendmsg(fd[0], header, 0x4000) == -32);
    close(fd[0]);
}

static void *receive_signals(void *arg) {
    int fd = *(int *)arg;
    sigset_t mask;
    assert(!pthread_sigmask(SIG_BLOCK, NULL, &mask));
    assert(sigismember(&mask, SIGUSR1) && sigismember(&mask, SIGTERM));
    int own[] = {SIGUSR1, SIGUSR1, SIGINT, SIGTERM};
    unsigned linux_number[] = {10, 10, 2, 15};
    for (unsigned i = 0; i < sizeof own / sizeof own[0]; ++i) {
        assert(!kill(getpid(), own[i]));
        unsigned char bits[128] = {0}, info[128];
        bits[fd/8] |= 1u << (fd%8);
        int64_t timeout[] = {1, 0};
        assert(rattle_sys_select(1024, bits, NULL, NULL, timeout) == 1);
        assert(rattle_sys_read(fd, info, 127) == -22);
        assert(rattle_sys_read(fd, info, sizeof info) == sizeof info);
        uint32_t number;
        memcpy(&number, info, sizeof number);
        assert(number == linux_number[i]);
        timeout[0] = timeout[1] = 0;
        assert(rattle_sys_select(1024, bits, NULL, NULL, timeout) == 0);
    }
    return NULL;
}

static void signal_descriptors(void) {
    uint64_t mask = (1u << 1) | (1u << 9) | (1u << 14), forbidden = 1u << 8;
    assert(rattle_sys_signalfd4(UINT32_MAX, &mask, 7, 0) == -22);
    assert(rattle_sys_rt_sigprocmask_block(0, &forbidden, 0, 8) == -95);
    assert(rattle_sys_signalfd4(UINT32_MAX, &forbidden, 8, 0) == -95);
    int fd = (int)rattle_sys_signalfd4(UINT32_MAX, &mask, 8, 0x80000);
    assert(fd >= 0 && fd < 1024 && (fcntl(fd, F_GETFD) & FD_CLOEXEC));
    assert(rattle_sys_rt_sigprocmask_block(0, &mask, 0, 8) == 0);
    int alias = dup(fd);
    assert(alias >= 0 && alias < 1024);
    close(fd);
    pthread_t reader;
    assert(!pthread_create(&reader, NULL, receive_signals, &alias));
    assert(!pthread_join(reader, NULL));
    close(alias);
    int unrelated = kqueue();
    assert(unrelated >= 0);
    char buffer[128];
    assert(rattle_sys_read(unrelated, buffer, sizeof buffer) == -6);
    close(unrelated);
}

unsigned char rattle_main(void) {
    alarm(5);
    select_and_send();
    signal_descriptors();
    puts("Darwin runtime: select, vectored send and process-signal delivery passed");
    return 0;
}
