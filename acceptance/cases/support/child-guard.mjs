// Loaded with --import into an observation child of inChild (support/observation.mjs), before the observer module and
// any product module, so it sees every lifecycle failure of the child from its first line. The old pinned suites ran
// under node:test, which reported an unhandled rejection or an uncaught exception, even a late one, as a failure. Here
// such a failure, whenever it happens before exit and whatever listener the product adds, withholds the completion
// marker, and inChild fails the case. The marker is written on exit, after every timer and callback of the child has run.
import { writeSync } from "node:fs";

const MARKER = "ai-native-observation-child-complete";
let failed = false;
process.on("unhandledRejection", () => { failed = true; });
process.on("uncaughtExceptionMonitor", () => { failed = true; });
process.on("exit", (code) => { if (!failed && code === 0) writeSync(3, `\n${MARKER}\n`); });
