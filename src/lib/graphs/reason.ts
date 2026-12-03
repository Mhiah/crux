import type { Conclusion, Reevaluation, Research, StressTest, Thesis, WhatChanged } from "../types";
import type { GraphRunner } from "./client";
import { runInfo, type GraphRunInfo } from "./research";

/**
 * Thesis → stress test → re-evaluation → conclusion → what changed, as one run of the
 * crux-reason graph. Its script steps number the records and strip unknown citations; Crux
 * checks the citations again here, so a dead link can't reach the report either way.
 */

export type ReasonOutput = {
  route: "stands" | "qualified" | "overturned" | "insufficient";
  thesis: Thesis;
  stress_test: StressTest;
  reevaluation: Reevaluation;
  conclusion: Conclusion;
  what_changed: WhatChanged;
  warnings: string[];
};

export type GraphReasoning = ReasonOutput & { run: GraphRunInfo };

/** The facts the reasoning graphs see: everything but the quotes, which only the fact check needs. */
export function factsInput(research: Research) {
  return {
    sources: research.sources.map((s) => ({ id: s.id, kind: s.kind === "mock" ? "company_or_blog" : s.kind, flags: s.flags })),
    claims: research.claims.map((c) => ({
      id: c.id,
      text: c.text,
      category: c.category,
      stance: c.stance,
      source_ids: c.source_ids,
      unmatched_numbers: c.unmatched_numbers,
    })),
  };
}

export function keepKnownIds(ids: string[], valid: Set<string>, where: string, warnings: string[]): string[] {
  const unknown = ids.filter((id) => !valid.has(id));
  if (unknown.length) warnings.push(`${where} cited unknown ${unknown.join(", ")}; removed.`);
  return [...new Set(ids.filter((id) => valid.has(id)))];
}

export async function reasonOnGraphs(graphs: GraphRunner, question: string, research: Research): Promise<GraphReasoning> {
  const result = await graphs.run<ReasonOutput>("crux-reason", { question, ...factsInput(research) });
  const out = result.output;
  const warnings = [...out.warnings];

  if (!out.thesis.assumptions.length) throw new Error("The thesis stage returned no assumptions to stress-test.");
  const claims = new Set(research.claims.map((c) => c.id));
  const assumptions = new Set(out.thesis.assumptions.map((a) => a.id));
  const challenges = new Set(out.stress_test.challenges.map((c) => c.id));
  const k = (ids: string[], valid: Set<string>, where: string) => keepKnownIds(ids, valid, where, warnings);

  const thesis: Thesis = {
    ...out.thesis,
    supporting_claim_ids: k(out.thesis.supporting_claim_ids, claims, "Thesis"),
    assumptions: out.thesis.assumptions.map((a) => ({ ...a, supporting_claim_ids: k(a.supporting_claim_ids, claims, `Assumption ${a.id}`) })),
  };
  const stress_test: StressTest = {
    ...out.stress_test,
    challenges: out.stress_test.challenges.map((c) => ({
      ...c,
      target_assumption_ids: k(c.target_assumption_ids, assumptions, `Challenge ${c.id}`),
      claim_ids: k(c.claim_ids, claims, `Challenge ${c.id}`),
    })),
  };
  const reevaluation: Reevaluation = {
    ...out.reevaluation,
    assessments: out.reevaluation.assessments.map((a) => ({
      ...a,
      claim_ids: k(a.claim_ids, claims, `Assessment of ${a.assumption_id}`),
      challenge_ids: k(a.challenge_ids, challenges, `Assessment of ${a.assumption_id}`),
    })),
    changes: out.reevaluation.changes.map((c, i) => ({
      ...c,
      claim_ids: k(c.claim_ids, claims, `Change ${i + 1}`),
      challenge_ids: k(c.challenge_ids, challenges, `Change ${i + 1}`),
    })),
  };
  const conclusion: Conclusion = {
    ...out.conclusion,
    key_supporting_claim_ids: k(out.conclusion.key_supporting_claim_ids, claims, "Conclusion"),
    key_challenging_claim_ids: k(out.conclusion.key_challenging_claim_ids, claims, "Conclusion"),
  };
  const what_changed: WhatChanged = {
    ...out.what_changed,
    assumptions: out.what_changed.assumptions.map((a) => ({
      ...a,
      claim_ids: k(a.claim_ids, claims, `What changed, ${a.assumption_id}`),
      challenge_ids: k(a.challenge_ids, challenges, `What changed, ${a.assumption_id}`),
    })),
    changes: reevaluation.changes,
  };

  return { route: out.route, thesis, stress_test, reevaluation, conclusion, what_changed, warnings, run: runInfo(result) };
}
