// Acceptance cases of spec 003 (acceptance integration). Plan: specs/003-acceptance-integration/acceptance/plan.json.
// In-process form, for the native runner: the observer (inputs and raw product outputs) and the judge (expected values,
// assertions, TAP) chained in one process, through the same JSON data the trusted evaluator passes between its two
// containers (acceptance/cases/split.json).
import { observe } from "./003-acceptance-integration.observe.mjs";
import { judge } from "./003-acceptance-integration.judge.mjs";

await judge(JSON.parse(JSON.stringify(await observe())));
