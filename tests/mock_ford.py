"""A stand-in for Ford's servers, on loopback with real TLS. Paths are /{real host}/{real path}."""
import base64
import contextlib
import hashlib
import http.server
import json
import ssl
import struct
import subprocess
import sys
import threading
import time
import urllib.parse
from pathlib import Path

VIN = "1FTFW1E50NFA00001"
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


def make_certs(d: Path):
    """A CA, and a certificate valid only for the name `localhost`."""
    def run(*args):
        subprocess.run(["openssl", *args], cwd=d, check=True, capture_output=True)
    run("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "2",
        "-subj", "/CN=FordPass test CA", "-keyout", "ca.key", "-out", "ca.pem")
    run("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
        "-subj", "/CN=localhost", "-keyout", "leaf.key", "-out", "leaf.csr")
    (d / "ext").write_text("subjectAltName=DNS:localhost\n")
    run("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial",
        "-days", "2", "-extfile", "ext", "-out", "leaf.pem")


class MockFord:
    def __init__(self, certs: Path):
        self.lock = threading.Lock()
        self.requests = []          # (method, path)
        self.commands = []          # bodies Ford accepted
        self.problems = []          # protocol mistakes the client made
        self.secrets = set()        # every token handed out
        self.challenge = None       # PKCE challenge from the login URL
        self.code = "SECRET-code-1"
        self.secrets.add(self.code)
        self.serial = 0
        self.expires_in = 1800
        self.refresh_token = None
        self.ford_token = None
        self.auto_token = None
        self.revoked = False
        self.command_result = "SUCCESS"
        self.command_delay = 0.3
        self.vehicles = [VIN]
        self.injected = None        # text that takes the place of every name and status Ford sends
        self.auto_status = 200      # how the vehicle service answers a token request
        self.sockets = []
        mock = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_):
                pass

            def do_GET(self):
                mock.handle(self, b"")

            def do_POST(self):
                mock.handle(self, self.rfile.read(int(self.headers.get("Content-Length", 0))))

        class Server(http.server.ThreadingHTTPServer):
            def handle_error(self, request, address):
                # A client that rejects the certificate just hangs up.
                if not isinstance(sys.exception(), OSError):
                    super().handle_error(request, address)

        self.server = Server(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(certs / "leaf.pem", certs / "leaf.key")
        self.server.socket = ctx.wrap_socket(self.server.socket, server_side=True, do_handshake_on_connect=False)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()

    def count(self, part):
        return sum(part in path for _, path in self.requests)

    def new_token(self, kind):
        self.serial += 1
        token = f"SECRET-{kind}-{self.serial}"
        self.secrets.add(token)
        return token

    def expect(self, ok, what):
        if not ok:
            self.problems.append(what)
        return ok

    def ford_tokens(self):
        self.ford_token, self.refresh_token = self.new_token("ford"), self.new_token("refresh")
        return {"access_token": self.ford_token, "refresh_token": self.refresh_token,
                "expires_in": self.expires_in, "refresh_expires_in": 15552000}

    def handle(self, h, body):
        with self.lock:
            self.requests.append((h.command, h.path))
        url = urllib.parse.urlsplit(h.path)
        host, _, path = url.path[1:].partition("/")
        if path.endswith("/ws"):
            return self.websocket(h)
        with self.lock:
            status, reply = self.answer(h, host, path, body)
        data = json.dumps(reply).encode()
        h.send_response(status)
        h.send_header("Content-Type", "application/json")
        h.send_header("Content-Length", str(len(data)))
        h.end_headers()
        h.wfile.write(data)

    def answer(self, h, host, path, body):
        if host == "login.ford.com" and path.endswith("/oauth2/v2.0/token"):
            form = dict(urllib.parse.parse_qsl(body.decode()))
            digest = hashlib.sha256(form.get("code_verifier", "").encode()).digest()
            proof = base64.urlsafe_b64encode(digest).rstrip(b"=").decode()
            self.expect(proof == self.challenge, "PKCE verifier does not match the challenge")
            self.expect(form.get("redirect_uri") == "fordapp://userauthorized", "wrong redirect_uri")
            if form.get("code") != self.code:
                return 400, {"error": "invalid_grant", "error_description": "SECRET-echo " + form.get("code", "")}
            self.code = None
            self.idp_token = self.new_token("idp")
            return 200, {"access_token": self.idp_token}
        if host == "api.foundational.ford.com" and path == "api/token/v2/cat-with-b2c-access-token":
            self.expect(json.loads(body) == {"idpToken": self.idp_token}, "wrong idpToken")
            self.expect(h.headers.get("Application-Id"), "no Application-Id")
            return 200, self.ford_tokens()
        if host == "api.foundational.ford.com" and path == "api/token/v2/cat-with-refresh-token":
            if self.revoked:
                return 400, {"message": "Invalid or Expired Token", "errorCode": "460"}
            if not self.expect(json.loads(body) == {"refresh_token": self.refresh_token}, "stale refresh token used"):
                return 401, {"message": "no"}
            return 200, self.ford_tokens()
        if host == "accounts.autonomic.ai" and path == "v1/auth/oidc/token":
            form = dict(urllib.parse.parse_qsl(body.decode()))
            self.expect(form.get("subject_token") == self.refresh_token, "Autonomic exchange used a stale token")
            if self.auto_status != 200:
                return self.auto_status, {"error": "SECRET-echo"}
            self.auto_token = self.new_token("auto")
            return 200, {"access_token": self.auto_token, "refresh_token": self.new_token("auto-refresh"), "expires_in": self.expires_in}
        if host == "api.vehicle.ford.com" and path == "api/fpcpl-user-garage-service/v1/user/garage":
            if h.headers.get("auth-token") != self.ford_token:
                return 401, {}
            profile = {"model": self.injected or "F-150 Lightning", "year": self.injected or "2022"}
            return 207, [{"vin": v, "nickname": self.injected, "profile": profile, "capabilities": {}} for v in self.vehicles]
        if host == "api.autonomic.ai" and path.endswith("/commands"):
            if h.headers.get("Authorization") != f"Bearer {self.auto_token}":
                return 401, {}
            command = json.loads(body)
            command["_path"] = path
            self.commands.append(command)
            command_id = f"cmd-{len(self.commands)}"
            if self.command_result:
                value = {"toState": self.command_result}
                if self.command_result == "FAILURE":
                    value["data"] = {"commandError": {"commandExecutionFailure": {"oemErrorCode": "12", "oemErrorContext": "DOOR OPEN"}}}
                key = command["type"] if command["type"].endswith("Command") else command["type"] + "Command"
                self.push({"_data": {"states": {"commands": {key: {"commandId": "someone-else", "value": {"toState": "SUCCESS"}}}}}})
                self.push({"_data": {"states": {"commands": {key: {"commandId": command_id, "value": {"toState": "REQUEST_QUEUED"}}}}}})
                self.push({"_data": {"states": {"commands": {key: {"commandId": command_id, "value": value}}}}}, delay=self.command_delay)
            return 200, {"id": command_id}
        self.problems.append(f"unexpected request {h.command} {h.path}")
        return 404, {}

    def websocket(self, h):
        if h.headers.get("Authorization") != f"Bearer {self.auto_token}":
            h.send_error(401)
            return
        accept = base64.b64encode(hashlib.sha1((h.headers["Sec-WebSocket-Key"] + WS_GUID).encode()).digest()).decode()
        h.send_response(101)
        h.send_header("Upgrade", "websocket")
        h.send_header("Connection", "Upgrade")
        h.send_header("Sec-WebSocket-Accept", accept)
        h.end_headers()
        with self.lock:
            self.sockets.append(h)
        stamp = "2026-12-23T09:00:00Z"
        self.send_text(h, {"_data": {"vehicleId": VIN, "updateTime": stamp, "metrics": {
            "doorLockStatus": [{"updateTime": stamp, "vehicleDoor": "ALL_DOORS", "value": "LOCKED"}],
            "ignitionStatus": {"updateTime": stamp, "value": "OFF"},
            "odometer": {"updateTime": stamp, "value": 12345.6},
            "xevBatteryStateOfCharge": {"updateTime": stamp, "value": 81.5},
            "position": {"updateTime": stamp, "value": {"location": {"lat": 42.3, "lon": -83.2}}},
        }}})
        if self.injected:
            bad = self.injected
            self.send_text(h, {"_data": {"updateTime": bad, "metrics": {
                "doorLockStatus": [{"vehicleDoor": bad, "value": bad}], "ignitionStatus": {"value": bad},
                "alarmStatus": {"value": bad}, "tirePressureStatus": [{"vehicleWheel": bad, "value": bad}],
                "configurations": {bad: {"value": bad}}, bad: {"value": bad},
            }}})
        self.send_text(h, {"_data": {"metrics": {"xevBatteryStateOfCharge": {"updateTime": stamp, "value": 82.0}}}}, split=True)
        h.close_connection = True
        try:
            while h.connection.recv(4096):
                pass
        except OSError:
            pass
        with self.lock:
            self.sockets.remove(h)

    def push(self, message, delay=0.0):
        targets = list(self.sockets)

        def go():
            time.sleep(delay)
            for h in targets:
                # With two servers connected, one may have hung up already.
                with contextlib.suppress(OSError):
                    self.send_text(h, message)
        threading.Thread(target=go, daemon=True).start() if delay else go()

    @staticmethod
    def send_text(h, message, split=False):
        data = json.dumps(message).encode()
        # One message in two frames, to exercise reassembly.
        parts = [(0x01, data[:20]), (0x80, data[20:])] if split else [(0x81, data)]
        out = b""
        for first, part in parts:
            size = bytes([len(part)]) if len(part) < 126 else b"\x7e" + struct.pack(">H", len(part))
            out += bytes([first]) + size + part
        h.wfile.write(out)
        h.wfile.flush()
