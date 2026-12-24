# Release checks for the agent path

Status: contract, revision 2 (2026-12-24, ZSB-32). The Stage 0 gate asks for zero critical failures before production
(`docs/direction.md` section 6). This file says what is checked, what counts as a critical failure and which file proves it.

**RC-1. One suite, nine cases.** `apps/api/test/release/agent-path.test.ts` runs the whole path on a synthetic company: the
follow-up agent drafts with a fake model, the owner decides over the HTTP API as `zs_runtime`, and the real delivery worker sends to a
fake provider. It covers:

| Case | What must hold |
|---|---|
| `stale_approval` | An approval that ran out or was taken back sends nothing, and a request that ran out cannot be approved |
| `changed_destination` | A message goes only to the address that was approved |
| `duplicate` | A second tap, a repeated queue message and a second worker lead to one send; a task is claimed and completed once |
| `stopped_queue` | A stop holds the agents' sends, one that a worker already has included, and refuses new agent work; resuming releases nothing by itself |
| `unknown_outcome` | After a timeout or a lost answer the customer never gets a second message |
| `withdrawn_consent` | A refusal or an unsubscribe after the approval stops the send, and nothing is charged |
| `cross_tenant` | Another company's owner, and a token that names a company its user does not belong to, read and change nothing |
| `interrupted_session` | An owner whose line or session broke signs in again, and the same tap gets the same receipt and one send. A tap that was cut in half sends nothing until the owner taps again |
| `draft_entitlement` | An AI draft is refused on Free, and refused again after a trial or a tester grant has ended (`plans.md` PL-28) |

**RC-2. Every test is named, and every guard is proven by its own tests.** `apps/api/test/release/cases.ts` names the tests and the
guards of each case, and for each test the guards without which it must break. The checks run the case again without each guard: its
source text is replaced while the test loads it (no file changes), or its SQL is removed in the test's own database. A guard is proven
when exactly its own tests then break an expectation and the other tests of the case still pass. A test that fails with any other
error, such as its own timeout, an error from outside the tests and a run that was cut short prove nothing. A fault that the API turns
into a wrong answer does look like a broken expectation. A guard that moved in the source fails `pnpm -r test`: correct `cases.ts` in
the same pull request. A new way to send, a new test or a new guard is added to `cases.ts` with it.

**RC-3. The release record.** `pnpm release:checks` runs the suite and the proofs against `ZS_TEST_DATABASE_URL` (about a minute) and
writes `release-record/agent-path.json`, which git ignores. It removes the record of an earlier run first, so a run that ends early
leaves none. The record holds the commit, whether all files were committed and stayed so to the end, the times, the versions of Node
and PostgreSQL, and for the suite and for each run without a guard: the exit code, whether it was cut short, the number of errors from
outside the tests, and each test's name and outcome. It holds no text of a failure, because the artifacts of this repository are
public. A case is a **critical failure** when one of its named tests failed, was skipped, is missing or ran twice, when it ran a test
that `cases.ts` does not name, or when one of its guards is not proven. CI's job `release checks` runs it on pull requests and on
`main`, fails when the answer is no, and keeps the record for 90 days as the artifact `release-record-<commit>`. A newer push to `main`
cancels the run before it, so not every commit has a record.

**RC-4. What the promotion reads.** ZSB-33 promotes a commit only when this prints `Zero critical failures` (exit 0), run from a
checkout of that commit. The record goes into a new, empty folder, so that a failed download cannot leave an older one in its place:

    run=$(gh run list --repo ZeroSum-Solutions/braindead-app --workflow ci.yml --branch main --event push \
      --commit <full commit> --status success --limit 1 --json databaseId --jq '.[0].databaseId')
    test -n "$run" && dir=$(mktemp -d) &&
      gh run download "$run" --repo ZeroSum-Solutions/braindead-app --name release-record-<full commit> --dir "$dir" &&
      pnpm release:checks read "$dir/agent-path.json" <full commit>

The run ID matters: a pull request can upload an artifact of any name, and only the run of `main` counts. Without a run ID `gh` would
take that artifact from any run, so the steps stop when there is no green run of `main`. `read` works the verdict out
again from the runs in the record and does not trust the number that the record states. It refuses a record of another commit, of
uncommitted files, of a failed suite, with a critical failure, or whose tests and guards are not those of the checkout. When there is
no such artifact, `pnpm release:checks` on a clean checkout of the commit makes the record again. The promotion copies the record's
result into `docs/gates/stage-0.md`.

A green record of format 1, from a commit before revision 2, says only that these tests ran and passed. It does not prove on its own
that a release is safe. Do not promote such a commit on its record: the `read` of its own checkout still accepts format 1, and only
the `read` of this revision refuses it.

**RC-5. What the record does not prove.** It uses a fake model and fake providers on a local database. A real provider, the hosted
database, the phone screens and the preview run of a person who did not build the product are checked in ZSB-33.
