"""Read-only HTTPS fixture for Desktop's tracked install path. Loopback and test data only."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import ssl
import subprocess
import sys
import threading

if not __debug__:
    raise SystemExit('Run the verifier without -O')

root = Path.cwd().resolve()
assert root.name.startswith('lw-desktop-') and root.parent == Path(os.environ['TMPDIR']).resolve()
os.umask(0o077)
name = 'hermes-linked-work'
repo = root / (name + '.git')
assert (root/name/'.git').is_dir() and not repo.exists()
env = dict(PATH=os.defpath, HOME=str(root), GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM='1',
           GIT_TERMINAL_PROMPT='0', TMPDIR=str(root))
subprocess.run(['git', 'clone', '--quiet', '--bare', '--no-local', str(root/name), str(repo)],
               env=env, check=True, timeout=30)
(repo/'git-daemon-export-ok').touch()
cert = root/'lab.crt'
private = root/'lab.key'
subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
                '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
                '-keyout', str(private), '-out', str(cert)],
               env=env, stderr=subprocess.DEVNULL, check=True, timeout=30)
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain(cert, private)
private.unlink()


class Download(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.send_git('GET', '/info/refs?service=git-upload-pack')

    def do_POST(self):
        self.send_git('POST', '/git-upload-pack')

    def send_git(self, verb, suffix):
        if self.path != '/' + repo.name + suffix or self.headers.get('Authorization'):
            self.send_error(404)
            return
        length = int(self.headers.get('Content-Length', 0))
        if not 0 <= length <= 65536:
            self.send_error(413)
            return
        path, _, query = self.path.partition('?')
        git_env = dict(env, GIT_PROJECT_ROOT=str(root), REQUEST_METHOD=verb, PATH_INFO=path,
                       QUERY_STRING=query, CONTENT_LENGTH=str(length), REMOTE_ADDR='127.0.0.1',
                       CONTENT_TYPE='application/x-git-upload-pack-request' if verb == 'POST' else '')
        data = subprocess.run(['git', 'http-backend'], input=self.rfile.read(length),
                              capture_output=True, env=git_env, check=True, timeout=20).stdout
        headers, body = data.split(b'\r\n\r\n', 1)
        self.send_response(200)
        for item in headers.decode('ascii').split('\r\n'):
            key, _, value = item.partition(': ')
            if key.lower() == 'content-type':
                self.send_header(key, value)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)


with ThreadingHTTPServer(('127.0.0.1', 0), Download) as server:
    server.socket = ctx.wrap_socket(server.socket, server_side=True)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    print('https://127.0.0.1:' + str(server.server_port) + '/' + repo.name, flush=True)
    try:
        sys.stdin.buffer.read(1)
    finally:
        server.shutdown()
        thread.join()
