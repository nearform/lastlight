/**
 * The DurableStep conformance suite on the in-memory engine (#435, decision 16).
 * Phase 1 PR 3 runs the same suite on the OpenWorkflow adapter.
 */
import { describe, it } from "vitest";
import { durableStepConformance, memoryDriver } from "lastlight-workflow-engine/durable/testing";

durableStepConformance("memory", () => memoryDriver(), { describe, it });
