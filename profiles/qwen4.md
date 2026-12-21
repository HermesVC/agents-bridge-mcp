# Work profile: Qwen 4 (bridge id `*qwen4*`)

Measured on two PHP + JS tasks, ~70 stages (2026-12-07..17); details in the user's quality log for this model.
Parallel runs: 2 (`maxConcurrent` of its rule).

## Give it
- Small items against a precise spec, one item per run (typical run 6-16 min): code many times longer than its spec,
  checkable by tests or mutations; many tests from a detailed case list; behaviour-preserving refactors (its best
  mode); ports by pattern.
- Two threads on disjoint file sets work.
- Facts checks of a facts document the lead wrote (CONFIRMED/REFUTED/UNCLEAR with quotes) — precise.

## Do not give it
- Code review or any verdict ("is this safe", "is there a gap"): confident false claims; not fit for review.
- Several stages in one run, or rules left as hints: it puts logic where convenient, layers new mechanisms next to
  existing ones, reads a missing value as a silent default.

## Every prompt says
- Name the file and function for every new piece; "no new mechanism next to an existing one; if it does not fit,
  stop and report"; unknown input fails loudly.
- "Do not launch a reviewer; do not claim a review ran" — it has claimed a review that never happened.
- Comments written fresh (not copied from a template); domain terms named; files end with a newline.

## Check yourself
- Every claim in its report against the diff (reports sometimes overstate); an independent review after every item
  — almost every item needed one fix round.
