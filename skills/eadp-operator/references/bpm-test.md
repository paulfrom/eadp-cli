# BPM flow testing

Use the dedicated `bpm test` commands for a read-only forecast of one flow. They do not
create business records, start instances, handle tasks, publish drafts, or retry failed calls.

```text
eadp bpm test flows --env dev
eadp bpm test flows --env dev --flow 互转
eadp bpm test plan --env dev --flow <definition-id> --out test.json
eadp bpm test run --env dev --flow <definition-id> --file test.json --out result.json
eadp bpm test cover --env dev --flow <definition-id> --file test.json --out coverage.json
eadp bpm test run --env dev --flow <definition-id> --data '{"amount":10000,"fileType":"项目资料"}' --summary
```

1. If the exact definition is unconfirmed, discover it with `bpm test flows`. This command reads
   `/sei-bpm/defFlowDefinition/findByPage`, matching the frontend definition list, then joins flow
   type and business entity details. Results include `definitionId`, `defKey`, name, status,
   organization and `testable`. Use `flows[].selector` (always the definition ID) for a testable
   result. When multiple candidates remain, immediately ask the user to choose. Do not run repeated
   keyword probes, inspect source, or read graph conditions just to guess which definition was meant.
2. Resolve `flow` in `plan`/`run` by an exact definition ID, `defKey` or name. Flow type ID,
   code/name and entity code/name remain compatible selectors. A near match is never selected
   silently. `TEST_FLOW_NOT_FOUND` returns `requiredInput: "flow"` and candidate definition IDs;
   `TEST_FLOW_AMBIGUOUS` reports multiple exact matches. As with every CLI failure, stop and report
   instead of retrying with a candidate until the user requests a new action.
3. A definition selector fixes the default organization to that definition and exposes
   `selectedDefinitionId`. If a legacy flow type selector matches definitions in multiple
   organizations, ask the user to choose and pass `--org <id-code-or-unique-name>`.
4. Prefer `plan --out <test.json>`. It writes the `eadp.bpm.test.v1` input directly and prints only an
   `eadp.bpm.test.plan-summary.v1` containing the organization, required inputs and conditions. Do not
   rerun `plan` to inspect truncated output. `--summary` without `--out` prints the same summary but
   no input file; the default without either option retains the full `eadp.bpm.test.plan.v1` contract.
5. Show the condition `code`/`name`, current value and `inputRequired`. If `plan.requiredInputs`
   is non-empty, stop before `run` and ask the user for every missing test value. Never invent a
   value, reuse a historical one, or treat a null/empty default as a supplied answer. Only when all
   required values are supplied may the user edit `test.json`, or use `--data` for partial overrides.
6. For a general request to test a flow, use `cover`, not a single `run`. Cover first forecasts the
   supplied/default scenario, reads the same active version through `defFlowVersion/getFlowDesign`,
   constructs supported branch assignments and manual-gateway selections, then forecasts every
   distinct scenario. Prefer `cover --out <coverage.json>` to save the full result once and print an
   `eadp.bpm.test.coverage-summary.v1`. Use `run` only for one explicitly requested scenario.
7. Report `valid`, the active `version`, each scenario's `pathText` and `approvalNodes`, plus node,
   edge and branch coverage. `complete=true` requires every node and edge covered with no coverage
   issues. `complete=false` is not a successful full test: report `uncoveredNodes`,
   `uncoveredEdges`, `uncoveredBranches` and `issues` accurately. Unsupported expressions and the
   forecast service's fixed approve-only behavior must remain uncovered rather than guessed.
   Do not export or validate a graph unless the user explicitly requests graph-level verification.

For a manual exclusive gateway, supply selected edge IDs using `manualSelectLines` in the
input file or repeated `--select-line <edge-id>` options. If those paths are unknown, stop
and ask rather than guessing.

`businessCode` is only a local scenario label. It is not a real document ID and cannot resolve
document-bound solidified executors. Returned people are candidates, not final task owners;
manual selection, pool claiming and dynamic callbacks can change runtime assignments. The
forecast uses the matching published active version, not an unpublished imported draft.
Approve and counter-sign nodes forecast the approve path. If no edge is selected for a
manual exclusive gateway, the server forecasts its first edge; report this assumption.
