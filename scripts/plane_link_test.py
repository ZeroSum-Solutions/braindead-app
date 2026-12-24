"""Tests the script embedded in .github/workflows/plane-link.yml against an in-memory GitHub and Plane."""
import io, json, os, pathlib, re, textwrap, time, unittest, urllib.error, urllib.request
from contextlib import redirect_stdout
from unittest import mock

WORKFLOW = pathlib.Path(__file__).resolve().parent.parent / ".github" / "workflows" / "plane-link.yml"
PLANE_HOST, PR_URL = "plane.invalid", "https://github.com/example/repo/pull/7"
BASE = "https://" + PLANE_HOST
PREFIX = BASE + "/api/v1/workspaces/zerosum/"
GITHUB, REPO, SHA = "https://github-api.invalid", "example/repo", "5ea1" * 10
PLANE_KEY, GITHUB_TOKEN = "test-plane-key", "test-github-token"
reply = lambda body: io.BytesIO(json.dumps(body).encode())
http_error = lambda code: urllib.error.HTTPError("https://error.invalid", code, "error", {}, io.BytesIO())

# Everything in the workflow before the script, without comments and blank lines.
HEAD = """\
name: plane-link
on:
  push:
    branches: [main]
permissions:
  pull-requests: read
jobs:
  link:
    name: link work items
    runs-on: ubuntu-latest
    timeout-minutes: 10
    environment: plane
    steps:
      - name: Link ZSB keys to Plane
        env:
          PLANE_URL: ${{ secrets.PLANE_URL }}
          PLANE_API_KEY: ${{ secrets.PLANE_API_KEY }}
          GITHUB_TOKEN: ${{ github.token }}
        run: |
          python3 - <<'PLANE_LINK_PY'
""".splitlines()

def embedded_script():
    m = re.search(r"^( *)python3 - <<'PLANE_LINK_PY'\n(.*?)\n\1PLANE_LINK_PY\n", WORKFLOW.read_text(), re.S | re.M)
    if not m:
        raise AssertionError(f"no PLANE_LINK_PY block in {WORKFLOW}")
    return textwrap.dedent(m.group(2))

def pull(branch="", title="", body="", **changes):
    """A merged pull request, as GitHub lists it for its merge commit."""
    return {"number": 7, "html_url": PR_URL, "title": title, "body": body, "merged_at": "2026-12-24T03:50:18Z",
            "merge_commit_sha": SHA, "base": {"ref": "main"},
            "head": {"ref": branch, "repo": {"full_name": REPO}}, **changes}

class FakePlane:
    STATES = [{"id": f"s-{g}", "name": g.title(), "group": g, "sequence": i}
              for i, g in enumerate(("backlog", "unstarted", "started", "completed", "cancelled"))]
    def __init__(self, items, down=None, refuse_links=False):
        self.items = {n: {"id": f"i{n}", "state": f"s-{g}", "links": [], "comments": []} for n, g in items.items()}
        self.calls, self.down, self.refuse_links = [], down, refuse_links
    group = lambda self, n: self.items[n]["state"][2:]
    def answer(self, req):
        method, path = req.get_method(), req.full_url[len(PREFIX):].split("?")[0]
        body = json.loads(req.data) if req.data else None
        self.calls.append((method, path))
        if self.down:
            raise self.down
        if (m := re.fullmatch(r"issues/ZSB-(\d+)/", path)) and method == "GET":
            if int(m.group(1)) not in self.items:
                raise http_error(404)
            return reply({"project": "p1", "id": self.items[int(m.group(1))]["id"]})
        if path == "projects/p1/states/":
            return reply({"results": self.STATES, "next_page_results": False})
        m = re.fullmatch(r"projects/p1/issues/i(\d+)/(links/|comments/)?", path)
        assert m, path
        item, sub = self.items[int(m.group(1))], m.group(2)
        if sub:
            key = sub[:-1]
            if method == "POST" and key == "links" and self.refuse_links:
                raise http_error(409)
            if method == "POST":
                item[key].append(body)
            return reply({"results": item[key], "next_page_results": False})
        if method == "PATCH":
            item["state"] = body["state"]
        return reply({"state": item["state"]})

class FakeNet:
    """The script's one opener. Each request must carry the credential of its own host and no other."""
    def __init__(self, plane, answers):
        self.plane, self.answers, self.asked, self.errors = plane, list(answers), 0, []
    def open(self, req, timeout=None):
        try:
            assert timeout and timeout <= 10, f"timeout {timeout}"
            assert PLANE_KEY not in req.full_url and GITHUB_TOKEN not in req.full_url, "a credential in an address"
            headers = {k.lower(): v for k, v in req.header_items()}
            if req.full_url.startswith(PREFIX):
                assert headers.get("x-api-key") == PLANE_KEY and GITHUB_TOKEN not in str(headers), "Plane credentials"
                return self.plane.answer(req)
            assert req.full_url.split("?")[0] == f"{GITHUB}/repos/{REPO}/commits/{SHA}/pulls", req.full_url
            assert req.get_method() == "GET" and req.data is None, "GitHub is only read"
            assert headers.get("authorization") == f"Bearer {GITHUB_TOKEN}", "GitHub credentials"
            assert PLANE_KEY not in str(headers), "the Plane key went to GitHub"
            self.asked += 1
            answer = self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]
            if isinstance(answer, Exception):
                raise answer
            return reply(answer)
        except urllib.error.URLError:  # an answer of the fakes
            raise
        except Exception as err:  # a request the fakes do not know
            self.errors.append(repr(err))
            raise

def run(plane, *answers, asks=1, **env):
    """Runs the script for a push of SHA to main. Each answer is one GitHub reply; the last one repeats.
    asks is how often the script must ask GitHub. What must hold in every run is checked here."""
    net, out, sleep = FakeNet(plane, answers), io.StringIO(), mock.Mock()
    env = {"PLANE_URL": BASE, "PLANE_API_KEY": PLANE_KEY, "GITHUB_TOKEN": GITHUB_TOKEN, "GITHUB_API_URL": GITHUB,
           "GITHUB_REPOSITORY": REPO, "GITHUB_REF_NAME": "main", "GITHUB_SHA": SHA, **env}
    with (mock.patch.dict(os.environ, env, clear=True), mock.patch.object(time, "sleep", sleep),
          mock.patch.object(urllib.request, "build_opener", return_value=net) as build, redirect_stdout(out)):
        try:
            exec(compile(embedded_script(), str(WORKFLOW), "exec"), {"__name__": "__main__"})
        except SystemExit as ex:
            if ex.code not in (None, 0):
                raise AssertionError(f"script exited with {ex.code!r}:\n{out.getvalue()}")
    log = out.getvalue()
    if net.errors:
        raise AssertionError(f"unexpected requests: {net.errors}\n{log}")
    waits = [call.args[0] for call in sleep.call_args_list]
    if net.asked != asks or waits != [0, 5, 15][:asks]:
        raise AssertionError(f"asked GitHub {net.asked} times, waits {waits}")
    texts = [t for a in answers if isinstance(a, list) for p in a for t in (p["title"], p["body"], p["head"]["ref"])]
    if any(t and t in log for t in (PLANE_KEY, GITHUB_TOKEN, PLANE_HOST, *texts)):
        raise AssertionError("a secret or pull request text was printed")
    for call in build.call_args_list:  # a redirect must never carry a credential to another host
        if call.args[0]().redirect_request(urllib.request.Request(GITHUB), None, 302, "", {}, "https://other.invalid"):
            raise AssertionError("the script follows redirects")
    return log

class PlaneLinkTest(unittest.TestCase):
    def assert_linked(self, plane, *numbers):
        for n in numbers:
            item = plane.items[n]
            self.assertEqual(([l["url"] for l in item["links"]], len(item["comments"])), ([PR_URL], 1), n)
            self.assertIn(f"Merged: pull request #7 {PR_URL}", item["comments"][0]["comment_html"])

    def test_branch_and_title_keys_move_to_done_and_body_keys_only_get_the_link(self):
        p = FakePlane({21: "started", 24: "started", 13: "started"})
        log = run(p, [pull("ci/ZSB-24-plane-link-body", "fix: flaky deadline tests (ZSB-21)",
                           "Follow-up of ZSB-13; tracked as ZSB-13.")])
        self.assertEqual((p.group(24), p.group(21), p.group(13)), ("completed", "completed", "started"), log)
        self.assertNotIn(("PATCH", "projects/p1/issues/i13/"), p.calls)
        self.assertIn("ZSB-13: named only in the body", log)
        self.assert_linked(p, 13, 21, 24)
        p = FakePlane({40: "backlog"})
        run(p, [pull(title="fix: thing (zsb-040)", body="Closes ZSB-40.")])
        self.assertEqual(p.group(40), "completed")
        p = FakePlane({50: "started", 51: "backlog"})
        run(p, [pull("chore/tidy", "chore: tidy", "See ZSB-50 and ZSB-51.")])
        self.assertEqual((p.group(50), p.group(51), [c for c in p.calls if c[0] == "PATCH"]), ("started", "backlog", []))
        self.assert_linked(p, 50, 51)

    def test_only_whole_keys_count_and_the_branch_comes_first(self):
        for pr in (pull("chore/tidy", "chore: tidy", None), pull("fix/xZSB-60-ZSB61", "ZSB-62b ABC-63 ZSB-12345678")):
            p = FakePlane({})
            run(p, [pr])
            self.assertEqual(p.calls, [])
        p = FakePlane({1234: "started"})
        run(p, [pull("fix/ZSB-1234")])
        self.assertEqual(p.group(1234), "completed")
        p = FakePlane({n: "started" for n in range(1, 8)})
        log = run(p, [pull("fix/ZSB-7", "fix: ZSB-6, ZSB-7", "ZSB-1 ZSB-2 ZSB-3 ZSB-4 ZSB-5")])
        self.assertEqual([path for _, path in p.calls if path.startswith("issues/")],
                         [f"issues/ZSB-{n}/" for n in (7, 6, 1, 2, 3)])
        self.assertIn("::warning::7 ZSB keys found; linking the first 5", log)

    def test_finished_work_stays_and_a_second_run_adds_nothing(self):
        p = FakePlane({60: "started", 61: "cancelled", 62: "completed"})
        for _ in range(2):
            run(p, [pull("fix/ZSB-60", "fix: thing (ZSB-61, ZSB-62)")])
        self.assertEqual((p.group(60), p.group(61), p.group(62)), ("completed", "cancelled", "completed"))
        self.assertEqual([c for c in p.calls if c[0] == "PATCH"], [("PATCH", "projects/p1/issues/i60/")])
        self.assert_linked(p, 60, 61, 62)

    def test_only_the_pull_request_that_this_commit_merged_counts(self):
        for reason, asks, changes in (
            ("still open", 3, {"merged_at": None}),
            ("another merge commit", 3, {"merge_commit_sha": "0" * 40}),
            ("another base branch", 3, {"base": {"ref": "release"}}),
            ("a fork", 1, {"head": {"ref": "fix/ZSB-70", "repo": {"full_name": "stranger/repo"}}}),
            ("a deleted fork", 1, {"head": {"ref": "fix/ZSB-70", "repo": None}}),
        ):
            with self.subTest(reason):
                p = FakePlane({70: "started"})
                run(p, [pull("fix/ZSB-70", "fix: ZSB-70", "ZSB-70", **changes)], asks=asks)
                self.assertEqual((p.calls, p.group(70)), ([], "started"))
        p = FakePlane({70: "started", 71: "started"})
        run(p, [pull("fix/ZSB-70", merged_at=None), pull("fix/ZSB-71")])
        self.assertEqual((p.group(70), p.group(71)), ("started", "completed"))

    def test_waits_for_github_and_an_outage_is_only_a_warning(self):
        p = FakePlane({80: "started"})
        run(p, [], http_error(502), [pull("fix/ZSB-80")], asks=3)
        self.assertEqual(p.group(80), "completed")
        for answer in ([], http_error(403), urllib.error.URLError("down"), {"message": "not a list"}):
            with self.subTest(repr(answer)):
                p = FakePlane({80: "started"})
                self.assertIn("::warning::no merged pull request found", run(p, answer, asks=3))
                self.assertEqual(p.calls, [])
        for env in ({"PLANE_URL": ""}, {"PLANE_API_KEY": ""}, {"PLANE_URL": "http://" + PLANE_HOST}):
            with self.subTest(str(env)):
                p = FakePlane({80: "started"})
                self.assertIn("::warning::PLANE_URL or PLANE_API_KEY", run(p, [pull("fix/ZSB-80")], asks=0, **env))
                self.assertEqual(p.calls, [])
        p = FakePlane({80: "started"}, down=urllib.error.URLError(f"no certificate for {PLANE_HOST}"))
        self.assertIn("::warning::ZSB-80: URLError", run(p, [pull("fix/ZSB-80")]))
        p = FakePlane({82: "started"})  # ZSB-81 is not in Plane: the next key still moves
        self.assertIn("::warning::ZSB-81: Plane answered HTTP 404", run(p, [pull("fix/ZSB-81", "fix: ZSB-82")]))
        self.assertEqual(p.group(82), "completed")
        p = FakePlane({80: "started"}, refuse_links=True)  # the comment and the move still happen
        self.assertIn("::warning::ZSB-80: link not added (HTTP 409)", run(p, [pull("fix/ZSB-80")]))
        self.assertEqual((p.group(80), len(p.items[80]["comments"])), ("completed", 1))

    def test_pull_request_text_is_only_data(self):
        evil = "ZSB-90 $(touch pwned) `id` '; x\n::error::pwned\nPLANE_LINK_PY\n<img src=x>"
        p = FakePlane({90: "started"})
        log = run(p, [pull(evil, evil, evil)])
        self.assertEqual((p.group(90), p.items[90]["links"][0]["title"]), ("completed", "PR #7: " + evil))
        self.assert_linked(p, 90)
        for word in ("pwned", "PLANE_LINK_PY", "<img", "::"):
            self.assertNotIn(word, log)
            self.assertNotIn(word, p.items[90]["comments"][0]["comment_html"])

    def test_nothing_but_the_script_runs_next_to_the_secrets(self):
        lines = [l for l in WORKFLOW.read_text().splitlines() if l.strip() and not l.lstrip().startswith("#")]
        self.assertEqual(lines[:len(HEAD)], HEAD)  # no checkout, no action, no other shell line or expression
        self.assertEqual([i for i, l in enumerate(lines) if l.strip() == "PLANE_LINK_PY"], [len(lines) - 1])
        self.assertNotIn("${{", embedded_script())

if __name__ == "__main__":
    unittest.main(verbosity=2)
