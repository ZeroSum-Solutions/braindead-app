"""BT-8: sign-in values echoed by a page never reach the API in event URLs or artifact names."""
import tempfile, unittest, urllib.parse
from pathlib import Path
from browser_runner.client import JobClient
from browser_runner.config import RunnerConfig
from browser_runner.loop import Outcome, run_once
from browser_runner.redact import Redactor
from tests.test_runner import TOKEN, FakeApi, claim, start_server

USER, PW = "alice.planted@clinic.example", "Zq-PLANTED-pw-4417"
leaks = lambda blob: [f for f in (USER, PW, urllib.parse.quote(USER, safe=""), urllib.parse.quote_plus(USER))
                      if f.lower() in blob.lower()]

class RedactorTests(unittest.TestCase):
    def test_variants_idempotence_placeholder_and_none(self):
        r = Redactor({"username": USER, "password": PW})
        txt = f"Hi {USER.upper()} {urllib.parse.quote(USER, safe='')} {PW.lower()} /users/{USER}"
        self.assertEqual(r.text(txt), "Hi {{username}} {{username}} {{password}} /users/{{username}}")
        for creds in ({"username": "name", "password": "word"}, {"username": "a", "password": "user"}):
            rc = Redactor(creds)
            once = rc.text(f"x {creds['username']} {creds['password']} y")
            self.assertEqual(rc.text(once), once)
            self.assertIn("{{username}}", once)
        rp = Redactor({"username": "alice", "password": "{{username}}-Tail9!"})
        self.assertEqual(rp.text("pw={{username}}-Tail9! user=alice"), "pw={{password}} user={{username}}")
        self.assertEqual(rp.text("{{username}} {{password}}"), "{{username}} {{password}}")
        self.assertEqual(Redactor(None).text("anything"), "anything")

    def test_hooks_redact_event_urls_and_artifact_names(self):
        _, url = start_server(FakeApi, self)
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        FakeApi.log, FakeApi.claims = [], [dict(claim(), credentials={"username": USER, "password": PW})]
        cfg = RunnerConfig(url, TOKEN, Path(root.name), 1)
        class Echoing:
            def run(self, got, profile, hooks):
                u = urllib.parse.quote(USER, safe="")
                hooks.record_step(1, {"action": "open", "url": f"https://portal.example.test/users/{u}/{PW}"})
                hooks.save_artifact("invoice_pdf", f"{PW.upper()}-{USER}.pdf", b"%PDF-1.4 fake")
                return Outcome("read_done")
        self.assertTrue(run_once(cfg, JobClient(cfg), Echoing()))
        blob = "\n".join(f"{urllib.parse.unquote_plus(p)}\n{p}\n{b.decode()}" for p, _, _, b in FakeApi.log if not p.endswith("/claim"))
        self.assertEqual(leaks(blob), [])
        self.assertIn("{{username}}", blob)

if __name__ == "__main__":
    unittest.main()
