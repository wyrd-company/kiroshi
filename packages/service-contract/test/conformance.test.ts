// Runs every conformance fixture against the contract's own rules.
import { test } from "node:test";

import { referenceImplementation, runConformance } from "../conformance/index.ts";

runConformance(referenceImplementation, test);
