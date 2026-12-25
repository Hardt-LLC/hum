"""Run the checked counter on Linux loopback and audit one process across connection churn."""
import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import select
import signal
import socket
import subprocess
import sys
import threading
import time


APP = Path('.hum/bin/examples/native/native').resolve()
GET = b'GET /api/count HTTP/1.1\r\nHost: localhost\r\n\r\n'
POST = b'POST /api/count HTTP/1.1\r\nHost: localhost\r\nContent-Type: text/plain\r\nContent-Length: '
LARGE = POST + b'65536\r\n\r\n' + b'x' * 65536
CLIENTS = 4
BATCH = 16
RSS_GROWTH_KIB = 32 * 1024


def require(ok, detail):
    if not ok:
        raise RuntimeError(detail)


def emit(kind, **fields):
    print(json.dumps(dict(type=kind, **fields), separators=(',', ':')), flush=True)


def resources(pid):
    proc = Path('/proc') / str(pid)
    fields = dict(line.split(':', 1) for line in (proc / 'status').read_text().splitlines())
    return dict(rssKiB=int(fields['VmRSS'].split()[0]), fds=len(os.listdir(proc / 'fd')), threads=int(fields['Threads']))


def event(app, state):
    if state == 'running':
        app.send_signal(signal.SIGUSR1)
    require(select.select([app.stderr], [], [], 5)[0], 'missing ' + state)
    report = json.loads(app.stderr.readline())
    require(report['event'] == 'hum.native' and report['state'] == state, report)
    return report


def response(stream, status):
    line = stream.readline(8193)
    require(line.startswith(b'HTTP/1.1 %d ' % status), line)
    headers = {}
    while True:
        line = stream.readline(8193)
        if line == b'\r\n':
            break
        key, value = line.split(b':', 1)
        headers[key.lower()] = value.strip()
    size = int(headers[b'content-length'])
    require(0 <= size <= 1024, size)
    body = stream.read(size)
    require(len(body) == size, 'short reply')
    if status == 200:
        require(headers[b'content-type'] == b'application/json' and body.isdigit(), body)
        return int(body)
    require(headers[b'connection'] == b'close' and stream.read(1) == b'', 'rejected connection reused')


def lane(addr, writer, initial, end, stop):
    value = initial
    cycles = rejected = empty = 0
    # Pace connection churn to stay below the local ephemeral port budget.
    while not stop.is_set() and (cycles < 2 or time.monotonic() < end):
        start = time.monotonic()
        if cycles % 8 == 0:
            with socket.create_connection(addr, 5):
                empty += 1
            for request, status in [(POST + b'5\r\n\r\nx', 400), (POST + b'65537\r\n\r\n', 413)]:
                with socket.create_connection(addr, 5) as sock, sock.makefile('rb') as stream:
                    sock.sendall(request)
                    sock.shutdown(socket.SHUT_WR)
                    response(stream, status)
                    rejected += 1
        with socket.create_connection(addr, 5) as sock, sock.makefile('rb') as stream:
            first = GET
            if writer:
                first = LARGE if cycles % 8 == 0 else POST + b'0\r\n\r\n'
                value += 1
            # Two batches on one connection exercise both pipelining and reuse.
            for batch in [first + GET * (BATCH // 2 - 1), GET * (BATCH // 2)]:
                sock.sendall(batch)
                for _ in range(BATCH // 2):
                    observed = response(stream, 200)
                    require(observed == value if writer else observed >= value, (observed, value))
                    value = observed
        cycles += 1
        time.sleep(max(0, start + 0.025 - time.monotonic()))
    return cycles, rejected, empty


def exercise(app, addr, seconds):
    event(app, 'ready')
    peak = {}
    accepted = writes = dispatched = errors = samples = 0
    # Drain the clients, not the process, after each load window. A single
    # end-of-run snapshot cannot distinguish a persistent leak from a spike.
    window = 1 if seconds == 2 else 300
    checkpoints = seconds // window
    for phase in range(checkpoints + 1):
        duration = window if phase else 0
        end = time.monotonic() + duration
        stop = threading.Event()
        with concurrent.futures.ThreadPoolExecutor(CLIENTS) as pool:
            runs = [pool.submit(lane, addr, i == 0, writes, end, stop) for i in range(CLIENTS)]
            try:
                while True:
                    done, pending = concurrent.futures.wait(runs, timeout=min(5, window / 4) if phase else 5,
                                                           return_when=concurrent.futures.FIRST_EXCEPTION)
                    for job in done:
                        job.result()
                    if not phase:
                        require(not pending, 'warmup timed out')
                        break
                    sample = resources(app.pid)
                    peak = {key: max(peak.get(key, 0), n) for key, n in sample.items()}
                    samples += 1
                    require(peak['rssKiB'] <= initial['rssKiB'] + RSS_GROWTH_KIB and
                            peak['fds'] <= initial['fds'] + 64 and peak['threads'] == initial['threads'], peak)
                    if not pending:
                        break
                    require(time.monotonic() < end + 10, 'load window timed out')
                    if samples % 12 == 0:
                        emit('sample', elapsed=int(time.monotonic() - start), resources=sample, counters=event(app, 'running'))
            finally:
                stop.set()
        for i, run in enumerate(runs):
            cycles, rejected, empty = run.result()
            accepted += cycles + rejected + empty
            dispatched += cycles * BATCH
            errors += rejected
            if i == 0:
                writes += cycles
        with socket.create_connection(addr, 5) as sock, sock.makefile('rb') as stream:
            sock.sendall(GET)
            require(response(stream, 200) == writes, 'missing or extra mutation')
        dispatched += 1
        accepted += 1
        deadline = time.monotonic() + 5
        while True:
            report = event(app, 'running')
            if report['accepted'] == accepted and report['active'] == 0:
                break
            require(time.monotonic() < deadline, report)
            time.sleep(0.02)
        expected = dict(dispatched=dispatched, completed=dispatched + errors, client_errors=errors,
                        in_flight=0, server_errors=0, accept_backoffs=0)
        require(all(report[k] == v for k, v in expected.items()), (expected, report))
        final = resources(app.pid)
        if not phase:
            initial = final
            emit('warm', resources=initial, counters=report)
            start = time.monotonic()
        else:
            require(final['fds'] == initial['fds'] and final['threads'] == initial['threads'] and
                    final['rssKiB'] <= initial['rssKiB'] + RSS_GROWTH_KIB, (initial, final))
            emit('checkpoint', elapsed=int(time.monotonic() - start), window=phase, writes=writes,
                 resources=final, counters=report)
    app.terminate()
    event(app, 'draining')
    stopped = event(app, 'stopped')
    require(stopped == dict(report, state='stopped') and app.wait(timeout=5) == 0, stopped)
    emit('pass', seconds=seconds, checkpoints=checkpoints, samples=samples, writes=writes, peak=peak, final=final, counters=stopped)


def main():
    profiles = {'smoke': 2, 'measure': 900, 'hour': 3600}
    if len(sys.argv) != 2 or sys.argv[1] not in profiles:
        sys.exit('Usage: python3 bench/reliability/native.py {smoke|measure|hour}')
    seconds = profiles[sys.argv[1]]
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        addr = sock.getsockname()
    env = {'PATH': '', 'HUM_NATIVE_CONTROL': '1', 'HUM_NATIVE_WORKERS': '4'}
    emit('environment', seconds=seconds, clients=CLIENTS, workers=4, batch=BATCH, rssGrowthBudgetKiB=RSS_GROWTH_KIB,
         sha256=hashlib.sha256(APP.read_bytes()).hexdigest())
    with subprocess.Popen([APP, 'serve', str(addr[1])], env=env, stderr=subprocess.PIPE, bufsize=0) as app:
        try:
            exercise(app, addr, seconds)
        finally:
            if app.poll() is None:
                app.kill()


if __name__ == '__main__':
    main()
