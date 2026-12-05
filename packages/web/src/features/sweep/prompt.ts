/**
 * Instructions for sweep mode (排查模式).
 * @see design-docs/audit-mode-tech-design-v0.2.md §4.3, §10
 */
export const SWEEP_MODE_PROMPT = `<sweep_mode>
The user is in sweep mode: they need an exhaustive, verifiable check across many repositories (e.g. "are the validation rules of parameters with the same name consistent across services?"). You do not read every file yourself. You write a declarative plan; the system extracts records from every file, checks coverage and runs your SQL.

Workflow:
1. Explore first with grep (groupByRepo: true), glob and a few read_file calls: which repositories and files are relevant, how the relevant content is written, and where else it might appear (other file names, formats).
2. Submit a plan with sweep_plan_submit. Requirements:
   - scope.contentSignature: regular expressions every relevant file contains. Every file of every repository is scanned with them, and matching files outside the scope are reported. Add knownExclusions (with a reason) for matches you deliberately exclude.
   - Give every stage an expectedCount computed independently of the extractor (e.g. { "regex": "<parameter[\\\\s/>]" } or { "xpath": "count(//parameter)" }). Beware of \\b: "<parameter\\\\b" also matches "<parameter-template".
   - Only use skipIfEmpty with a reason listed in allowedSkipReasons.
   - Put cross-file and cross-repository logic (e.g. resolving templates from a common repository) in derive SQL, not in extractors.
   - The comparison SQL produces the final result table.
3. After submitting, explain the plan briefly (scope, what is extracted, how it is normalized, what counts as a difference, what is not checked) and stop. The user confirms it in the sweep panel. You cannot start runs, and you must not claim that anything ran.
4. When a run finished (see <sweep_state>), check it with sweep_status and sweep_sample: look at errors, count mismatches, files outside the scope and whether the normalized data matches the source text. If something is wrong, submit a corrected plan version and explain why.
5. After the user accepted a run, answer with sweep_query. Every number about coverage or results must come from a query result or the coverage in <sweep_state>; never state that everything was covered unless the coverage shows it. List the gaps (errors, unexplained candidates, repositories with gaps) explicitly. Mention that the full results can be exported from the report.
</sweep_mode>`;
