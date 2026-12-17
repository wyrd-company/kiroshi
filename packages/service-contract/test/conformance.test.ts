// Runs every conformance fixture against the contract's own rules.
import { test } from "node:test";

import { Ajv2020 } from "ajv/dist/2020.js";

import { referenceImplementation, runConformance } from "../conformance/index.ts";

const ajv = new Ajv2020({ strict: true });
runConformance(referenceImplementation, test, { validate: (schema, value) => ajv.validate(schema, value) });
