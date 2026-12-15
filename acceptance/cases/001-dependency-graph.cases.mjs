// Acceptance cases of spec 001 (dependency graph). Plan: specs/001-dependency-graph/acceptance/plan.json.
// In-process form, for the native runner: the observer (inputs and raw product outputs) and the judge (expected values,
// assertions, TAP) chained in one process, through the same JSON data the trusted evaluator passes between its two
// containers (acceptance/cases/split.json).
import { observe } from "./001-dependency-graph.observe.mjs";
import { judge } from "./001-dependency-graph.judge.mjs";

await judge(JSON.parse(JSON.stringify(await observe())));
