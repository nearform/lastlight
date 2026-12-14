/**
 * The DurableStep conformance suite on the OpenWorkflow adapter (#435 Phase 1
 * PR 3), on every database leg: the same suite the in-memory engine passes
 * (`conformance.test.ts`), so a workflow behaves the same on both.
 */
import { describe, it } from "vitest";
import { durableStepConformance } from "lastlight-workflow-engine/durable/testing";
import { LEGS } from "./support/legs.js";
import { owDriver } from "./support/ow-driver.js";

// Real time and a real database: the sleep and timeout cases wait 1.5 s each.
const CASE_TIMEOUT_MS = 30_000;

for (const leg of LEGS) {
  durableStepConformance(`openworkflow on ${leg.name}`, () => owDriver(leg), {
    describe,
    it: (name, fn) => it(name, fn, CASE_TIMEOUT_MS),
  });
}
