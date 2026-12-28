// The conformance suite. Every fixture runs against an implementation of the contract's rules:
// the reference rules in src/ by default, and the service's own components when a later task
// wires them in through the same interfaces. Each fixture is synthetic: no real server, user or
// credential appears in it.
import * as reference from "../src/index.ts";
import { runDecisions } from "./run-decisions.ts";
import type { ConformanceOptions, DecisionRules, Register } from "./run-decisions.ts";
import { runLifecycle } from "./run-lifecycle.ts";
import type { LifecycleRules } from "./run-lifecycle.ts";

export * from "./world.ts";
export * from "./calls.ts";
export * from "./assignment.ts";
export * from "./placement.ts";
export * from "./adding.ts";
export * from "./signin.ts";
export * from "./team.ts";
export * from "./updates.ts";
export * from "./sources.ts";
export * from "./transcripts.ts";
export * from "./lifecycle.ts";
export * from "./scope.ts";
export { errorShape, runDecisions } from "./run-decisions.ts";
export type { ConformanceOptions, DecisionRules, Register } from "./run-decisions.ts";
export { runLifecycle } from "./run-lifecycle.ts";
export type { LifecycleRules } from "./run-lifecycle.ts";

/** Every rule an implementation provides to the conformance suite. */
export type ContractImplementation = DecisionRules & LifecycleRules;

/** The contract's own rules. */
export const referenceImplementation: ContractImplementation = reference;

/** Runs every fixture against an implementation. */
export function runConformance(implementation: ContractImplementation, register: Register, options: ConformanceOptions): void {
  runDecisions(implementation, register, options);
  runLifecycle(implementation, register);
}
