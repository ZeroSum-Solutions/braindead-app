"""Tests the script embedded in .github/workflows/plane-link.yml against an in-memory Plane."""
import io, json, os, pathlib, re, textwrap, unittest, urllib.request
from contextlib import redirect_stdout
from unittest import mock

WORKFLOW = pathlib.Path(__file__).resolve().parent.parent / ".github" / "workflows" / "plane-link.yml"
BASE, PR_URL = "https://plane.invalid", "https://github.com/example/repo/pull/7"
PREFIX = BASE + "/api/v1/workspaces/zerosum/"
reply = lambda body: io.BytesIO(json.dumps(body).encode())

def embedded_script():
    m = re.search(r"^( *)python3 - <<'PLANE_LINK_PY'\n(.*?)\n\1PLANE_LINK_PY\n", WORKFLOW.read_text(), re.S | re.M)
    if not m:
        raise AssertionError(f"no PLANE_LINK_PY block in {WORKFLOW}")
    return textwrap.dedent(m.group(2))

class FakePlane:
    STATES = [{"id": f"s-{g}", "name": g.title(), "group": g, "sequence": i}
              for i, g in enumerate(("backlog", "unstarted", "started", "completed", "cancelled"))]
    def __init__(self, items):
        self.items = {n: {"id": f"i{n}", "state": f"s-{g}", "links": [], "comments": []} for n, g in items.items()}
        self.calls, self.errors = [], []
    group = lambda self, n: self.items[n]["state"][2:]
    def open(self, req, timeout=None):
        try:
            return self.answer(req)
        except Exception as err:
            self.errors.append(repr(err))
            raise
    def answer(self, req):
        url, method = req.full_url, req.get_method()
        assert url.startswith(PREFIX), url
        path, body = url[len(PREFIX):].split("?")[0], json.loads(req.data) if req.data else None
        self.calls.append((method, path))
        if (m := re.fullmatch(r"issues/ZSB-(\d+)/", path)) and method == "GET":
            return reply({"project": "p1", "id": self.items[int(m.group(1))]["id"]})
        if path == "projects/p1/states/":
            return reply({"results": self.STATES, "next_page_results": False})
        m = re.fullmatch(r"projects/p1/issues/i(\d+)/(links/|comments/)?", path)
        assert m, path
        item, sub = self.items[int(m.group(1))], m.group(2)
        if sub:
            key = sub[:-1]
            if method == "POST":
                item[key].append(body)
            return reply({"results": item[key], "next_page_results": False})
        if method == "PATCH":
            item["state"] = body["state"]
        return reply({"state": item["state"]})

def run(plane, action, merged=False, branch="", title="", body=""):
    env = {"PLANE_URL": BASE, "PLANE_API_KEY": "test-key", "PR_ACTION": action, "PR_MERGED": str(merged).lower(),
           "PR_STATE": "closed" if action == "closed" else "open", "PR_BASE": "main", "DEFAULT_BRANCH": "main",
           "PR_URL": PR_URL, "PR_NUMBER": "7", "PR_TITLE": title, "PR_BRANCH": branch, "PR_BODY": body}
    out = io.StringIO()
    with (mock.patch.dict(os.environ, env, clear=True),
          mock.patch.object(urllib.request, "build_opener", return_value=plane),
          redirect_stdout(out)):
        try:
            exec(compile(embedded_script(), str(WORKFLOW), "exec"), {"__name__": "__main__"})
        except SystemExit as ex:
            if ex.code not in (None, 0):
                raise AssertionError(f"script exited with {ex.code!r}:\n{out.getvalue()}")
    if plane.errors:
        raise AssertionError(f"unexpected Plane requests: {plane.errors}\n{out.getvalue()}")
    return out.getvalue()

class PlaneLinkTest(unittest.TestCase):
    def test_merge_open_title_body_and_edit_idempotency(self):
        p = FakePlane({21: "started", 24: "started", 13: "started"})
        log = run(p, "closed", merged=True, branch="ci/ZSB-24-plane-link-body",
                  title="fix: flaky deadline tests (ZSB-21)", body="Follow-up of ZSB-13; tracked as ZSB-13.")
        self.assertEqual((p.group(24), p.group(21), p.group(13)), ("completed", "completed", "started"), log)
        self.assertNotIn(("PATCH", "projects/p1/issues/i13/"), p.calls)
        self.assertEqual(([l["url"] for l in p.items[13]["links"]], len(p.items[13]["comments"])), ([PR_URL], 1))
        self.assertIn("ZSB-13: named only in the body", log)
        p = FakePlane({30: "backlog", 31: "unstarted"})
        run(p, "opened", branch="feat/ZSB-30-thing", body="Needs ZSB-31 first.")
        self.assertEqual((p.group(30), p.group(31), len(p.items[31]["links"])), ("started", "unstarted", 1))
        p = FakePlane({40: "started"})
        run(p, "closed", merged=True, title="fix: thing (zsb-040)", body="Closes ZSB-40.")
        self.assertEqual(p.group(40), "completed")
        p = FakePlane({50: "started", 51: "backlog"})
        run(p, "closed", merged=True, branch="chore/tidy", title="chore: tidy", body="See ZSB-50 and ZSB-51.")
        self.assertEqual((p.group(50), p.group(51), [c for c in p.calls if c[0] == "PATCH"]), ("started", "backlog", []))
        for n in (50, 51):
            self.assertEqual(([l["url"] for l in p.items[n]["links"]], len(p.items[n]["comments"])), ([PR_URL], 1))
        p = FakePlane({60: "started"})
        for _ in range(2):
            run(p, "edited", body="tracked as ZSB-60")
        self.assertEqual((len(p.items[60]["comments"]), len(p.items[60]["links"])), (1, 1))

if __name__ == "__main__":
    unittest.main(verbosity=2)
