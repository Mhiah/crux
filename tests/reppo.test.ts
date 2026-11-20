import { describe, expect, it } from "vitest";
import { CRUX_REVIEW_CRITERIA, buildReppoPayload, inspectReppoPayload } from "../src/lib/reppo/payload";
import { normalizeReppoResponse, submitReppo } from "../src/lib/reppo/client";
import type { ResearchProject } from "../src/lib/types";
import type { ReppoReview } from "../src/lib/reppo/types";
import { runResearch } from "../src/lib/pipeline";
import { MockReasoning, MockSearch } from "../src/lib/mock/providers";

process.env.CRUX_MOCK_DELAY_MS = "0";
async function fixture(): Promise<ResearchProject> {
  const result = await runResearch("Should we launch AI bookkeeping for Nigerian SMEs?", {
    reasoning: new MockReasoning(), search: new MockSearch(),
  });
  return { ...result, mode: "live" };
}
describe("S2 independent evaluation", () => {
  it("submits a compact evidence-linked SERV trace as an AI response with its prompt", async () => {
    const data = buildReppoPayload(await fixture());
    expect(data.taskType).toBe("response");
    expect(data.input).toMatch(/^User prompt: Should we launch AI bookkeeping/);
    expect(data.input).toMatch(/AI response:/);
    for (const criterion of CRUX_REVIEW_CRITERIA) expect(data.input).toContain(criterion);
    expect(inspectReppoPayload(await fixture()).criteria_count).toBe(5);
    expect(new TextEncoder().encode(data.payload).length).toBeLessThanOrEqual(18_000);
    // The Eval Router's input limit is 50 KB.
    expect(new TextEncoder().encode(data.input).length).toBeLessThan(50_000);
    expect(inspectReppoPayload(await fixture()).request_bytes).toBeLessThan(25_000);
    const trace = JSON.parse(data.payload);
    expect(trace.audit).toHaveLength(6);
    expect(trace.claims[0].quotes.length).toBeGreaterThan(0);
  });
  it("rejects mock and incomplete runs", async () => {
    const project = await fixture();
    expect(() => buildReppoPayload({ ...project, mode: "mock" })).toThrow();
    expect(() => buildReppoPayload({ ...project, status: "failed" })).toThrow();
  });
  it("posts { taskType, input } to the Eval Router with bearer auth and reads the new id", async () => {
    const project = await fixture();
    const transport = (async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe("https://eval.reppo.xyz/api/v1/agents/evals");
      expect(init?.method).toBe("POST");
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer test-key");
      const submitted = JSON.parse(String(init?.body));
      expect(Object.keys(submitted).sort()).toEqual(["input", "taskType"]);
      expect(submitted.taskType).toBe("response");
      expect(submitted.input).toMatch(/cited source quotations/);
      return new Response(JSON.stringify({ id: "ev_abc123", status: "QUEUED", score: null, result: null }), { status: 201 });
    }) as typeof fetch;
    await expect(submitReppo(project, "test-key", transport)).resolves.toBe("ev_abc123");
  });
  it("surfaces a short Reppo HTTP 400 validation message", async () => {
    const project = await fixture();
    const transport = (async () => new Response(JSON.stringify({ error: "payload is invalid" }), {
      status: 400, headers: { "Content-Type": "application/json" },
    })) as typeof fetch;
    await expect(submitReppo(project, "test-key", transport))
      .rejects.toMatchObject({ status: 400, reason: "payload is invalid" });
  });
  it("does not mark an incomplete response as settled", () => {
    const pending: ReppoReview = { eval_id: "eval_1234", submitted_at: "2026-11-03T00:00:00Z", status: "pending", critiques: [] };
    expect(normalizeReppoResponse({ status: "pending" }, pending).status).toBe("pending");
    const settled = normalizeReppoResponse({
      verdict: { decision: "revise", score: 71, confidence: "high" },
      action: { route: "review" },
      verdicts: [{ dimension: "Evidence", critique: "Needs primary sources", score: 58 }],
      peerAssessmentCount: 3,
    }, pending);
    expect(settled).toMatchObject({ status: "settled", decision: "revise", score: 71, peer_assessment_count: 3 });
    expect(settled.critiques[0].critique).toMatch(/primary sources/);
  });
});

describe("verdict checks", () => {
  const pending: ReppoReview = { eval_id: "eval_1234", submitted_at: "2026-11-03T00:00:00Z", status: "pending", critiques: [] };
  it("keeps Reppo's own status so a slow review is visible", () => {
    const checked = normalizeReppoResponse({ data: { status: "in_review" } }, pending);
    expect(checked).toMatchObject({ status: "pending", reppo_status: "in_review" });
    expect(checked.checked_at).toBeTruthy();
  });
  it("accepts a decision at the top level as well as under verdict", () => {
    expect(normalizeReppoResponse({ status: "settled", decision: "Accept", score: 80 }, pending)).toMatchObject({ status: "settled", decision: "accept" });
  });
});

describe("reading a settled verdict", () => {
  const pending: ReppoReview = { eval_id: "eval_1234", submitted_at: "2026-11-03T00:00:00Z", status: "pending", critiques: [] };
  it("stops waiting when Reppo says SETTLED, and lists the fields it couldn't read", () => {
    const r = normalizeReppoResponse({ data: { status: "SETTLED", evalId: "eval_1234", outcome_blob: { x: 1 } } }, pending);
    expect(r.status).toBe("settled");
    expect(r.unread_fields?.join(" ")).toMatch(/outcome_blob\{x\}/);
  });
  it("reads other common shapes for the decision, score and critiques", () => {
    const r = normalizeReppoResponse({
      status: "SETTLED",
      result: { outcome: "REJECTED", finalScore: 41 },
      assessments: [{ criterion: "Evidence", feedback: "Quotes are thin." }, { criterion: "Confidence", comment: "Overstated." }],
    }, pending);
    expect(r).toMatchObject({ status: "settled", decision: "reject", score: 41 });
    expect(r.critiques.map((c) => c.dimension)).toEqual(["Evidence", "Confidence"]);
    expect(r.unread_fields).toBeUndefined();
  });
  it("keeps waiting while Reppo is still working", () => {
    expect(normalizeReppoResponse({ status: "PENDING" }, pending).status).toBe("pending");
  });
});

describe("reviewer labels", () => {
  it("names unnamed critiques by reviewer, and relabels older saves", async () => {
    const pending: ReppoReview = { eval_id: "e", submitted_at: "2026-11-03T00:00:00Z", status: "pending", critiques: [] };
    const r = normalizeReppoResponse({ verdict: { decision: "revise" }, verdicts: [{ critique: "Thin evidence." }, { rationale: "Overconfident." }] }, pending);
    expect(r.critiques.map((c) => c.dimension)).toEqual(["Reviewer 1", "Reviewer 2"]);
    const { reviewerLabel } = await import("../src/components/reppo-review");
    expect(reviewerLabel("Criterion 3")).toBe("Reviewer 3");
    expect(reviewerLabel("Evidence")).toBe("Evidence");
  });
});

describe("Reppo Eval Router results (November 2026 API)", () => {
  const pending: ReppoReview = { eval_id: "ev_abc123", submitted_at: "2026-11-20T00:00:00Z", status: "pending", critiques: [] };
  it("keeps waiting while QUEUED or PROCESSING", () => {
    for (const status of ["QUEUED", "PROCESSING"]) {
      const r = normalizeReppoResponse({ id: "ev_abc123", status, score: null, route: null, result: null, trace: null, error: null }, pending);
      expect(r).toMatchObject({ status: "pending", reppo_status: status });
      expect(r.failed).toBeUndefined();
    }
  });
  it("reads a COMPLETED verdict: score, decision, confidence, route, reason, rubric and each evaluator's reasoning", () => {
    const r = normalizeReppoResponse({
      id: "ev_abc123", status: "COMPLETED", score: 64, route: "review",
      result: {
        score: 64, decision: "reject", confidence: "medium", route: "review",
        reason: "The conclusion leans on pilot studies without control groups.",
        rubric_scores: { accuracy: 70, evidence_quality: 55 },
        consensus: { method: "median" }, gates: [], explain: { confidence_checks: [], route_reasons: ["score below threshold"] },
      },
      trace: { evaluators: [
        { name: "judge-a", score: 60, reasoning: "Several figures come from vendor surveys." },
        { name: "judge-b", score: 68, reasoning: "Counter-evidence on burnout is handled well." },
      ] },
      error: null,
    }, pending);
    expect(r).toMatchObject({ status: "settled", decision: "reject", score: 64, confidence: "medium", route: "review" });
    expect(r.rubric).toEqual([{ dimension: "accuracy", score: 70 }, { dimension: "evidence quality", score: 55 }]);
    expect(r.critiques.map((c) => c.dimension)).toEqual(["Overall", "Reviewer 1", "Reviewer 2"]);
    expect(r.critiques[0].critique).toMatch(/pilot studies/);
    expect(r.critiques[1]).toMatchObject({ critique: "Several figures come from vendor surveys.", score: 60 });
    expect(r.unread_fields).toBeUndefined();
  });
  it("still reads the overall reason when the trace has no reasoning", () => {
    const r = normalizeReppoResponse({ status: "COMPLETED", result: { score: 88, decision: "accept", confidence: "high", route: "ship", reason: "Well sourced." }, trace: {} }, pending);
    expect(r).toMatchObject({ status: "settled", decision: "accept", route: "ship" });
    expect(r.critiques).toEqual([{ dimension: "Overall", critique: "Well sourced." }]);
  });
  it("marks a FAILED evaluation as failed, not settled, so it can be requested again", () => {
    const r = normalizeReppoResponse({ status: "FAILED", result: null, error: "Evaluator timeout" }, pending);
    expect(r.status).toBe("pending");
    expect(r.failed).toBe("Evaluator timeout");
  });
});
