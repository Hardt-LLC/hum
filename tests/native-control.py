"""Linux/x86-64: run the Rattle app without a launcher or PATH."""
from contextlib import ExitStack
import json
import os
import resource
import select
import signal
import socket
import subprocess
import time
import unittest


APP = os.path.abspath('.hum/bin/examples/native/native')
GET = b'GET /api/count HTTP/1.1\r\nHost: localhost\r\n\r\n'
POST = b'POST /api/count HTTP/1.1\r\nHost: localhost\r\nContent-Type: text/plain\r\nContent-Length: '


def available_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return str(sock.getsockname()[1])


class Control(unittest.TestCase):
    def test_limits_fail_closed(self):
        for key, bad in [('MAX_BODY', ['0', '01', '', '-1', '65537']),
                         ('MAX_REQUESTS', ['0', '+1', '129', '01', '']), ('CONTROL', ['0', 'true', ''])]:
            for value in bad:
                with self.subTest(key=key, value=value):
                    result = subprocess.run([APP, 'serve', available_port()], timeout=3, capture_output=True,
                                            env={'PATH': '', 'HUM_NATIVE_' + key: value})
                    self.assertEqual(result.returncode, 1, result.stderr)

    def event(self, app, state):
        self.assertTrue(select.select([app.stderr], [], [], 5)[0], state)
        line = app.stderr.readline()
        self.assertNotIn(b'secret', line)
        record = json.loads(line)
        self.assertEqual(record['event'], 'hum.native')
        self.assertEqual(record['state'], state)
        return record

    def test_descriptor_pressure_preserves_existing_connections_and_recovers(self):
        port = available_port()
        addr = ('127.0.0.1', int(port))
        env = {'PATH': '', 'HUM_NATIVE_CONTROL': '1', 'HUM_NATIVE_WORKERS': '1'}

        def restrict():
            resource.setrlimit(resource.RLIMIT_NOFILE, (16, 16))

        def check(sock, stream):
            sock.sendall(GET)
            self.assertTrue(stream.readline().startswith(b'HTTP/1.1 200 '))
            while stream.readline() not in (b'', b'\r\n'):
                pass
            self.assertEqual(stream.read(1), b'0')

        with subprocess.Popen([APP, 'serve', port], env=env, stderr=subprocess.PIPE, bufsize=0,
                              preexec_fn=restrict) as app:
            try:
                self.event(app, 'ready')
                with socket.create_connection(addr, 3) as peer, peer.makefile('rb') as stream:
                    check(peer, stream)
                    with ExitStack() as held:
                        for _ in range(16):
                            held.enter_context(socket.create_connection(addr, 3))
                        deadline = time.monotonic() + 3
                        while True:
                            app.send_signal(signal.SIGUSR1)
                            snapshot = self.event(app, 'running')
                            if snapshot['accept_backoffs']:
                                break
                            self.assertLess(time.monotonic(), deadline, snapshot)
                            time.sleep(0.02)
                        self.assertGreater(snapshot['active'], 1)
                        self.assertLess(snapshot['active'], 16)
                        check(peer, stream)
                    with socket.create_connection(addr, 3) as fresh, fresh.makefile('rb') as reader:
                        check(fresh, reader)
                    check(peer, stream)
                app.terminate()
                self.event(app, 'draining')
                final = self.event(app, 'stopped')
                self.assertEqual([final[k] for k in ('active', 'dispatched', 'completed', 'server_errors')], [0, 4, 4, 0])
                self.assertEqual(app.wait(timeout=3), 0)
            finally:
                if app.poll() is None:
                    app.kill()

    def test_limits_status_and_stop(self):
        for workers, stop in [('1', signal.SIGINT), ('4', signal.SIGTERM)]:
            with self.subTest(workers=workers):
                port = available_port()
                env = {'PATH': '', 'HUM_NATIVE_CONTROL': '1', 'HUM_NATIVE_WORKERS': workers,
                       'HUM_NATIVE_MAX_BODY': '6', 'HUM_NATIVE_MAX_REQUESTS': '2'}
                with subprocess.Popen([APP, 'serve', port], env=env, stderr=subprocess.PIPE, bufsize=0) as app:
                    try:
                        self.event(app, 'ready')
                        def connect():
                            return socket.create_connection(('127.0.0.1', int(port)), 3)

                        def exchange(request):
                            with connect() as sock:
                                sock.sendall(request)
                                with sock.makefile('rb') as stream:
                                    return stream.read()

                        replies = exchange(POST + b'6\r\n\r\nsecret' + GET + POST + b'0\r\n\r\n')
                        self.assertEqual(replies.count(b'HTTP/1.1 200 '), 2)
                        self.assertEqual(replies.count(b'Connection: close'), 1)
                        self.assertTrue(replies.endswith(b'\r\n\r\n1'))
                        # Reject before waiting for any of the seven bytes.
                        self.assertTrue(exchange(POST + b'7\r\n\r\n').startswith(b'HTTP/1.1 413 '))
                        self.assertTrue(exchange(GET + GET).endswith(b'\r\n\r\n1'))
                        app.send_signal(signal.SIGUSR1)
                        active = self.event(app, 'running')
                        self.assertEqual([active[key] for key in ('accepted', 'dispatched', 'completed',
                                                                  'in_flight', 'client_errors', 'server_errors')], [3, 4, 5, 0, 1, 0])
                        with connect() as peer:
                            peer.sendall(GET + POST + b'6\r\n\r\ns')
                            with peer.makefile('rb') as stream:
                                self.assertTrue(stream.readline().startswith(b'HTTP/1.1 200 '))
                                while stream.readline() not in (b'', b'\r\n'):
                                    pass
                                self.assertEqual(stream.read(1), b'1')
                                app.send_signal(stop)
                                self.event(app, 'draining')
                                self.assertEqual(stream.read(), b'')
                        final = self.event(app, 'stopped')
                        self.assertEqual([final[key] for key in ('dispatched', 'completed', 'in_flight', 'active', 'accept_backoffs')], [5, 6, 0, 0, 0])
                        self.assertEqual(app.wait(timeout=3), 0)
                    finally:
                        if app.poll() is None:
                            app.kill()


if __name__ == '__main__':
    unittest.main()
