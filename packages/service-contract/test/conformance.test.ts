// Runs every conformance fixture against the contract's own rules.
import { test } from "node:test";

import { Ajv2020 } from "ajv/dist/2020.js";

import { referenceImplementation, runConformance } from "../conformance/index.ts";

import { readSchemas } from "../tools/generate-contract.ts";

const ajv = new Ajv2020({ strict: true });
const { api } = readSchemas();
ajv.addSchema(api);
const callRequest = ajv.getSchema(`${api.$id}#/$defs/CallRequest`)!;
runConformance(referenceImplementation, test, { validate: (schema, value) => ajv.validate(schema, value), validateRequest: (request) => callRequest(request) === true });
