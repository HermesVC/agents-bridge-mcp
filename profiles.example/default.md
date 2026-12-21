# Work profile: unknown model (default)

No measured profile exists for this model. Treat it as a new model on probation:
- small items against a precise spec, one per run; the lead reviews everything and checks every claim;
- no code review or verdicts delegated to it;
- every prompt forbids launching a reviewer or subagent and running make/docker/npm install;
- log every run in a new quality log for this model, and write its profile (`profiles/<id>.md` plus a match rule in
  `agents.config.json`) once its strengths and failure modes are known.
