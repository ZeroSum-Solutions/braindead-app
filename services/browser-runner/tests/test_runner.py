"""Standard-library tests for the runner skeleton (loopback only)."""
import json, tempfile, threading, unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest import mock
from browser_runner.client import ApiFailure, JobClient
from browser_runner.config import ConfigError, RunnerConfig, load_config, profile_dir
from browser_runner.loop import Admission, Outcome, run_once

TENANT, TARGET = "6f1c2a9e-3b4d-4e8f-9a1b-2c3d4e5f6a70", "5b7d9f1a-2c4e-4a6b-8d0f-1a2b3c4d5e6f"
RUN, TOKEN, LEASE = "11111111-1111-4111-8111-111111111111", "t" * 32, "l" * 32
ENV = {"ANONYMIZED_TELEMETRY": "false", "BROWSER_USE_CLOUD_SYNC": "false",
       "ZS_API_URL": "https://api.example.test", "BROWSER_RUNNER_TOKEN": TOKEN, "BROWSER_ROOT": "/var/zs-browser"}
claim = lambda: {"runId": RUN, "tenantId": TENANT, "targetId": TARGET, "leaseToken": LEASE, "month": "2026-09"}
env_with = lambda **kw: {**ENV, **kw}

class FakeApi(BaseHTTPRequestHandler):
    log, claims = [], []
    control = {"stop": None, "step": 4, "stepLimits": {"maxRequestBytes": 32000, "maxOutputTokens": 300}}
    log_message = lambda *a: None
    def _reply(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        FakeApi.log.append((self.path, self.headers.get("Authorization"), self.headers.get("Lease-Token"), body))
        if self.headers.get("Authorization") != f"Bearer {TOKEN}":
            return self._reply(401, {"error": {"code": "Unauthorized"}})
        if self.path.endswith("/claim"):
            return self._reply(200, {"claim": FakeApi.claims.pop(0) if FakeApi.claims else None})
        if self.headers.get("Lease-Token") != LEASE:
            return self._reply(403, {"error": {"code": "Forbidden"}})
        return self._reply(200, FakeApi.control) if self.path.endswith("/control") else (
            self._reply(200, {"status": "completed"}) if self.path.endswith("/finish") else self._reply(201, {"ok": True}))

def start_server(handler, test=None):
    srv = HTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    if test:
        test.addCleanup(srv.server_close)
        test.addCleanup(srv.shutdown)
    return srv, f"http://127.0.0.1:{srv.server_port}"

def mk_handler(fn):
    class H(BaseHTTPRequestHandler):
        log_message = lambda *a: None
        def _run(self):
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            st, hdrs, body = fn(self)
            self.send_response(st)
            for k, v in (hdrs | {"Content-Length": str(len(body))}).items():
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(body)
        do_GET = do_POST = _run
    return H

class ConfigTests(unittest.TestCase):
    def test_config_validation_and_redaction(self):
        for name in ("ANONYMIZED_TELEMETRY", "BROWSER_USE_CLOUD_SYNC"):
            for val in (None, "true", "False", ""):
                e = {k: v for k, v in ENV.items() if k != name} | ({} if val is None else {name: val})
                with self.subTest(name=name, val=val), self.assertRaises(ConfigError) as err:
                    load_config(e)
                self.assertIn(name, str(err.exception))
        with self.assertRaises(ConfigError) as err:
            load_config(env_with(BROWSER_RUNNER_TOKEN="zq9-planted"))
        self.assertNotIn("zq9-planted", str(err.exception))
        for bad in (
            "http://api.example.test", "http://127.0.0.1.attacker.example", "http://127.0.0.1.attacker.example:8787",
            "http://127.0.0.1@evil.example", "http://user:pw@127.0.0.1:8787", "https://user@api.example.test",
            "http://127.0.0.1:8787?x=1", "http://127.0.0.1:8787#frag", "https://api.example.test?x=1",
            "http://localhost.evil.example", "http://[::1].evil.example", "https://", "ftp://127.0.0.1", "http://127.0.0.1:notaport",
        ):
            with self.subTest(bad=bad), self.assertRaises(ConfigError):
                load_config(env_with(ZS_API_URL=bad))
        with self.assertRaises(ConfigError):
            load_config(env_with(BROWSER_ROOT="relative/path"))
        for g in ("http://127.0.0.1:8787", "http://localhost:8787", "http://[::1]:8787",
                  "http://127.0.0.1", "https://api.example.test/base"):
            self.assertEqual(load_config(env_with(ZS_API_URL=g)).api_url, g)
        cfg = load_config(ENV)
        self.assertEqual(profile_dir(cfg, TENANT, TARGET), Path("/var/zs-browser") / TENANT / TARGET / "profile")
        for bad in ("../x", "a/b", ""):
            with self.assertRaises(ConfigError):
                profile_dir(cfg, bad, TARGET)

class LoopTests(unittest.TestCase):
    def test_idle_run_crash_auth_and_redirects(self):
        _, url = start_server(FakeApi, self)
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        FakeApi.log, FakeApi.claims = [], []
        cfg = RunnerConfig(url, TOKEN, Path(root.name), 1)
        client = JobClient(cfg)
        class Never:
            run = lambda *a: (_ for _ in ()).throw(AssertionError("no job, no executor"))
        self.assertFalse(run_once(cfg, client, Never()))
        FakeApi.log, FakeApi.claims = [], [claim()]
        seen = {}
        class Fake:
            def run(self, got, profile, hooks):
                seen["profile"], seen["step"] = profile, hooks.before_step()
                hooks.record_step(seen["step"].step, {"action": "open", "url": "https://portal.example.test/invoices?" + "q" * 2000})
                hooks.record_step(3, {"action": "open"})  # The report of an earlier step, sent again.
                hooks.save_artifact("invoice_pdf", "2026-09-001.pdf", b"%PDF-1.4 fake")
                return Outcome("read_done")
        self.assertTrue(run_once(cfg, client, Fake()))
        self.assertEqual(seen["profile"], Path(root.name) / TENANT / TARGET / "profile")
        self.assertTrue(seen["profile"].is_dir())
        self.assertEqual(seen["step"], Admission(None, 4, 32000, 300))
        self.assertEqual(json.loads(FakeApi.log[2][3]), {
            "action": "open", "url": ("https://portal.example.test/invoices?" + "q" * 2000)[:2000], "step": 4})
        self.assertEqual(json.loads(FakeApi.log[3][3]), {"action": "open", "step": 3})
        self.assertEqual([e[0] for e in FakeApi.log], [
            "/browser-runner/v1/claim", f"/browser-runner/v1/runs/{RUN}/control", *[f"/browser-runner/v1/runs/{RUN}/events"] * 2,
            f"/browser-runner/v1/runs/{RUN}/artifacts?kind=invoice_pdf&name=2026-09-001.pdf", f"/browser-runner/v1/runs/{RUN}/finish",
        ])
        self.assertEqual((json.loads(FakeApi.log[-1][3]), all(e[2] == LEASE for e in FakeApi.log[1:])), ({"outcome": "read_done"}, True))
        for answer, step in (({"stop": "killed"}, Admission("killed")), ({"stop": None, "step": 4}, None), ({}, None)):
            FakeApi.log, FakeApi.claims, seen["step"] = [], [claim()], None
            with self.subTest(answer=answer), mock.patch.object(FakeApi, "control", answer):
                self.assertTrue(run_once(cfg, client, Fake()))
                self.assertEqual(seen["step"], step)
                self.assertEqual(json.loads(FakeApi.log[-1][3]) == {"outcome": "stopped", "reason": "runner_error"}, step is None)
        FakeApi.log, FakeApi.claims = [], [claim()]
        class Boom:
            run = lambda *a: (_ for _ in ()).throw(RuntimeError("password=hunter2 in a stack trace"))
        self.assertTrue(run_once(cfg, client, Boom()))
        self.assertEqual(json.loads(FakeApi.log[-1][3]), {"outcome": "stopped", "reason": "runner_error"})
        self.assertNotIn(b"hunter2", b"".join(e[3] for e in FakeApi.log))
        with self.assertRaises(ApiFailure) as err:
            JobClient(RunnerConfig(url, "x" * 32, cfg.browser_root, 1)).claim()
        self.assertEqual(err.exception.status, 401)
        hits, box = [], {}
        _, surl = start_server(mk_handler(lambda r: (
            hits.append((r.command, r.path, r.headers.get("Authorization"), r.headers.get("Lease-Token"))),
            (200, {}, b"{}"))[1]), self)
        _, furl = start_server(mk_handler(lambda r: (box["status"], {"Location": f"{surl}/stolen"}, b"")), self)
        rc = JobClient(RunnerConfig(furl, TOKEN, Path("/var/zs-browser"), 1))
        for st in (301, 302, 303, 307, 308):
            box["status"] = st
            with self.subTest(status=st), self.assertRaises(ApiFailure) as err:
                rc.claim()
            self.assertEqual(err.exception.status, st)
            with self.subTest(status=st, op="event"), self.assertRaises(ApiFailure):
                rc.event(RUN, LEASE, {"type": "step"})
        self.assertEqual(hits, [])

if __name__ == "__main__":
    unittest.main()
