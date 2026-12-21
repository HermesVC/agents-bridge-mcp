# Work profile: Mistral 5 nano (bridge id `nemochonk-*`)

Measured on a multi-stage feature of a PHP + JS web application (2026-12-21); details in the user's quality log for this model. Parallel runs: 1 (`maxConcurrent` of its rule).

## Give it
- Large implementation tasks against a precise spec: several stages in one run is fine (3 stages, ~1100 lines,
  PHP + LANG + JS, done in 34 min with 0 blockers in the review). Do not cut a spec into small items for it.
- A fix round after the lead's review (6 items in ~10 min).

## Do not give it (without the user's explicit approval)
- Code review: excellent but very slow. Default reviewer is the lead. Only on a hard token diet (near a limit reset)
  and after the user's yes; then `timeout_ms` 30-40 min (10 min ended a review with no answer).
- Facts collection / scouting: correct but slow and very long (20 min, 1561 lines for ~25 questions). The lead reads
  the code itself.

## Every prompt says
- "In this session do not run a code review and do not launch any reviewer or subagent; the review is done separately
  by the lead." It otherwise obeys AGENTS.md and starts a reviewer inside the run.
- "Do not run make, docker, phpunit, composer, npm install or the bundle build." It otherwise runs repository chores
  (it ran `make ai-skills-sync`).
- Very short thinking; nothing beyond the listed items; stop and report the spec line and the code line when the spec
  does not fit — it stops correctly and does not work around a ban.
- "Keep working until done; your final message must be the full report, never a one-word answer."

## Never
- A steering message that asks for a one-word reply ("reply OK"): it answers that word and ends the run with it
  (a large task ended after 46 s, nothing done). Put rules into the prompt itself.

## Check yourself
- Mutations it names but cannot run (PHP without docker): run each one; twice a named test did not catch the mutation.
- It reports "NOT RUN" honestly; its JS mutation tables (run by itself) were correct.

## Defaults
- Edit runs: `timeout_ms` up to 3 h for a multi-stage task. One thread unless the user says the server has two.
