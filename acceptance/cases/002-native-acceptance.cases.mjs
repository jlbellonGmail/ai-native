// Acceptance cases of spec 002 (native acceptance). Plan: specs/002-native-acceptance/acceptance/plan.json.
// In-process form, for the native runner: the observer (inputs and raw product outputs) and the judge (expected values,
// assertions, TAP) chained in one process, through the same JSON data the trusted evaluator passes between its two
// containers (acceptance/cases/split.json).
import { observe } from "./002-native-acceptance.observe.mjs";
import { judge } from "./002-native-acceptance.judge.mjs";

await judge(JSON.parse(JSON.stringify(await observe())));
