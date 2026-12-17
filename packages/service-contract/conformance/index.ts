// The conformance suite. Every fixture runs against an implementation of the contract's rules:
// the reference rules in src/ by default, and the service's own components when a later task
// wires them in through the same interfaces. Each fixture is synthetic: no real server, user or
// credential appears in it.
import * as reference from "../src/index.ts";
import { runDecisions } from "./run-decisions.ts";
import type { DecisionRules, Register } from "./run-decisions.ts";

export * from "./world.ts";
export * from "./calls.ts";
export * from "./assignment.ts";
export { errorShape, runDecisions } from "./run-decisions.ts";
export type { DecisionRules, Register } from "./run-decisions.ts";

/** Every rule an implementation provides to the conformance suite. */
export type ContractImplementation = DecisionRules;

/** The contract's own rules. */
export const referenceImplementation: ContractImplementation = reference;

/** Runs every fixture against an implementation. */
export function runConformance(implementation: ContractImplementation, register: Register): void {
  runDecisions(implementation, register);
}
