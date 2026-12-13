# Parity ledger

Once a workflow's port has merged, any PR that changes that workflow's YAML behaviour must update the port in the same PR or add a line here. That covers the YAML file, the prompts it consumes, its handlers, and the runner, admission or resume behaviour it relies on. The cut-over PR does not merge while any line is open.

| Date | PR | Workflow | YAML-side change | Port change needed | Status |
|---|---|---|---|---|---|
