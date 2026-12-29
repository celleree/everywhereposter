# Codex Workflow

## Session start

Follow [the repository entry rules](../../AGENTS.md#start-here) and [default workflow](../../AGENTS.md#default-workflow). Check `git status --short`, `git log -5 --oneline`, the branch and base SHA before implementation. Run focused checks while iterating and use matching CI for broad coverage.

## Project-continuation workflow

When asked to continue EverywherePoster without a narrower task:

1. Read `CURRENT_WORK.md`.
2. Verify the relevant live GitHub state rather than trusting stale checkpoint text blindly.
3. Identify the highest-priority active workstream that is not externally blocked.
4. Classify the next checkpoint as COMPLETE, PARTIAL, NOT STARTED, or BLOCKED when useful.
5. Convert only confirmed remaining work into the smallest coherent investigation/PR.
6. Keep architecture, sequencing, and integration decisions at the coordinator/root-agent level.
7. Reassess `CURRENT_WORK.md` after a meaningful merged checkpoint; update it only when project state materially changed.

Do not infer that a merged repository change is deployed, that external provider verification is complete, or that a product capability is live without the required evidence.

## ChatGPT-managed checkpoints

Follow the [implementation cycle](CHATGPT_CODEX_HANDOFF.md#chatgpt-managed-implementation-cycle) for scope, review and repairs. Respect an explicit plan-only request. Continue authorized implementation without a second plan approval.

## Review depth

Use [risk and review requirements](../../AGENTS.md#review-depth-and-risk) and [review limits](CHATGPT_CODEX_HANDOFF.md#review-depth-and-edge-cases). A changed HEAD needs fresh review when required.

## Measure the composer pilot

From `postiz-app/`, run `pnpm --silent agent:compare < /private/pair.json`. Supply two sanitized summaries with matching task class and check. The command prints candidate minus baseline for each measure. This synthetic example shows the input format.

```json
{
  "baseline":  {"classId":"composer-recovery","checkId":"unit","durationMs":5000,"input_tokens":null,"output_tokens":null,"reviewFindings":1,"repairCount":1},
  "candidate": {"classId":"composer-recovery","checkId":"unit","durationMs":4500,"input_tokens":null,"output_tokens":null,"reviewFindings":0,"repairCount":0}
}
```

Measure the same interval from task start through verification, count distinct confirmed review findings and repair iterations, and use only [reported usage](../../scripts/agents/codex-execution.md). Keep unknowns null. Test runtime alone measures only the check. Keep evidence private under the [learning pilot](../../scripts/agents/development-learning.md). Compare similar workloads and include failures before drawing conclusions.

## Brain update protocol

Update the brain only when a lesson is durable and likely to prevent future wasted work.

Follow the [durable learning order](../../AGENTS.md#durable-learning). Prefer a regression test when the issue is reproducible.

Good brain entries:

- A verified root cause and fix pattern that cannot be better enforced elsewhere.
- A failed approach that future agents may realistically retry.
- A product/platform contract that constrains future changes.
- A deployment or operations rule that protects live data.
- A known issue with clear reproduction or scope.

Do not add speculation, routine syntax/type/build fixes, expected failed experiments, one-off command output, temporary local state, transient service failures, abandoned ideas without durable constraints, secrets, or large logs.

## Where to put knowledge

- `CURRENT_WORK.md`: current priorities, workstream state, and the next bounded checkpoint.
- `PRODUCT_TRUTH.md`: durable product behavior and promises.
- `REPOSITORY_ROUTING.md`: subsystem/file routing.
- `WORKED_LEARNINGS.md`: durable fixes/patterns that are not better enforced elsewhere.
- `FAILED_APPROACHES.md`: attempted approaches that should not be repeated.
- `KNOWN_ISSUES.md`: unresolved issues and current risk.
- `DEPLOYMENT_NOTES.md`: deployment, hosting, Docker, database, and verification notes.

Keep `CURRENT_WORK.md` concise and state-oriented; it is not a changelog.
