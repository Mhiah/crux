/* eslint-disable @typescript-eslint/no-explicit-any -- graph outputs are patched loosely in tests */
import { describe, expect, it } from "vitest";
import { OutOfCredits } from "../src/lib/credits";
import { graphIdsFromEnv, ServGraphs, type GraphRun, type GraphRunner } from "../src/lib/graphs/client";
import { GRAPH_SCHEMAS, type GraphName } from "../src/lib/graphs/schemas";
import { MockReasoning, MockSearch } from "../src/lib/mock/providers";
import { runResearch } from "../src/lib/pipeline";
import { buildWhatChanged, conclude, formThesis, reevaluate, stressTest } from "../src/lib/reasoning/stages";
import { collectResearch } from "../src/lib/research/collect";
import type { PipelineEvent } from "../src/lib/types";

process.env.CRUX_MOCK_DELAY_MS = "0";
const QUESTION = "Should we launch an AI bookkeeping SaaS for Nigerian SMEs?";
const IDS = { "crux-plan": "gr_plan", "crux-evidence": "gr_evidence", "crux-reason": "gr_reason", "crux-revise": "gr_revise" } as const;

/**
 * Stands in for the four graphs: answers built from the direct pipeline's mock stages, so the
 * graph path can be checked against known outputs without spending credits.
 */
class FakeGraphs implements GraphRunner {
  calls: { graph: GraphName; input: any }[] = [];
  constructor(private patch: Partial<Record<GraphName, (out: any, input: any) => any>> = {}) {}

  async run<T>(graph: GraphName, input: any): Promise<GraphRun<T>> {
    this.calls.push({ graph, input });
    let output: any;
    const reasoning = new MockReasoning();
    if (graph === "crux-plan") {
      output = {
        mode: "new_question",
        queries: [
          { text: "Nigeria SME bookkeeping software failures", primary_pass: true },
          { text: "Nigeria SME accounting software adoption survey", primary_pass: true },
        ],
        query_for_critique: [],
        warnings: [],
      };
    } else if (graph === "crux-evidence") {
      const { research } = await collectResearch(QUESTION, reasoning, new MockSearch());
      output = {
        evidence_status: "balanced",
        claims: research.claims,
        sources: input.sources.map((s: any) => ({ id: s.id, kind: "research", flags: [] })),
        fact_check: research.fact_check,
        warnings: [],
      };
    } else if (graph === "crux-reason") {
      const research = { queries: [], sources: input.sources, claims: input.claims, fact_check: { extracted: 0, dropped: 0, flagged: 0 } };
      const thesis = (await formThesis(QUESTION, research, reasoning)).output;
      const test = (await stressTest(QUESTION, research, thesis, reasoning)).output;
      const reeval = (await reevaluate(QUESTION, research, thesis, test, reasoning)).output;
      const conclusion = (await conclude(QUESTION, research, thesis, test, reeval, reasoning)).output;
      output = { route: "qualified", thesis, stress_test: test, reevaluation: reeval, conclusion, what_changed: buildWhatChanged(thesis, test, reeval, conclusion), warnings: [] };
    } else {
      throw new Error(`No fake for ${graph}`);
    }
    output = this.patch[graph]?.(output, input) ?? output;
    return { output: output as T, graph, graph_id: IDS[graph], run_id: `run-${graph}`, duration_ms: 5 };
  }
}

describe("graph ids", () => {
  it("are used only when all four are set and look like gr_ ids", () => {
    const env = { CRUX_GRAPH_PLAN: "gr_a", CRUX_GRAPH_EVIDENCE: "gr_b", CRUX_GRAPH_REASON: "gr_c", CRUX_GRAPH_REVISE: "gr_d" };
    expect(graphIdsFromEnv(env)).toEqual({ "crux-plan": "gr_a", "crux-evidence": "gr_b", "crux-reason": "gr_c", "crux-revise": "gr_d" });
    expect(graphIdsFromEnv({ ...env, CRUX_GRAPH_REVISE: "" })).toBeNull();
    expect(graphIdsFromEnv({ ...env, CRUX_GRAPH_PLAN: "gpt-5.4-mini" })).toBeNull();
  });

  it("schemas list every property as required, as the console demands", () => {
    const walk = (s: any): void => {
      if (s?.type === "object" || (Array.isArray(s?.type) && s.type.includes("object"))) {
        expect(s.required.sort()).toEqual(Object.keys(s.properties).sort());
        expect(s.additionalProperties).toBe(false);
        Object.values(s.properties).forEach(walk);
      }
      if (s?.items) walk(s.items);
    };
    for (const { input, output } of Object.values(GRAPH_SCHEMAS)) {
      walk(input);
      walk(output);
    }
  });
});

describe("ServGraphs", () => {
  it("calls the Responses API with the gr_ id as the model and the input in instructions", async () => {
    const sent: any[] = [];
    const client: any = {
      responses: {
        create: (body: any) => {
          sent.push(body);
          return {
            withResponse: async () => ({
              data: { output_text: JSON.stringify({ ok: true }) },
              response: { headers: new Headers({ "x-openserv-request-id": "req_123" }) },
            }),
          };
        },
      },
    };
    const graphs = new ServGraphs("key", { ...IDS }, client);
    const run = await graphs.run<{ ok: boolean }>("crux-reason", { question: "Q?" });
    expect(sent[0]).toEqual({ model: "gr_reason", instructions: JSON.stringify({ question: "Q?" }) });
    expect(sent[0].input).toBeUndefined();
    expect(sent[0].stream).toBeUndefined();
    expect(run).toMatchObject({ output: { ok: true }, graph: "crux-reason", graph_id: "gr_reason", run_id: "req_123" });
  });
});

describe("runResearch on graphs", () => {
  it("runs every stage on the graphs and records the runs behind each", async () => {
    const graphs = new FakeGraphs();
    const events: PipelineEvent[] = [];
    const project = await runResearch(QUESTION, { reasoning: new MockReasoning(), search: new MockSearch(), graphs, onEvent: (e) => events.push(e) });

    expect(project.status).toBe("complete");
    expect(project.engine).toBe("graphs");
    expect(graphs.calls.map((c) => c.graph)).toEqual(["crux-plan", "crux-evidence", "crux-reason"]);
    expect(events.filter((e) => e.type === "stage_completed").map((e) => (e as any).stage)).toEqual([
      "research", "thesis", "stress_test", "reevaluation", "conclusion", "what_changed",
    ]);
    expect(project.audit[0].graph_runs?.map((r) => r.run_id)).toEqual(["run-crux-plan", "run-crux-evidence"]);
    expect(project.audit[1].graph_runs?.[0]).toMatchObject({ graph: "crux-reason", graph_id: "gr_reason" });
    const conclusion = project.audit.find((a) => a.stage === "conclusion")!;
    expect(conclusion.notes).toEqual(['A decision step chose the "qualified" conclusion writer.']);
    expect(conclusion.warnings.some((w) => w.includes("route"))).toBe(false);
    expect(project.conclusion).not.toBeNull();
    expect(project.what_changed?.assumptions.length).toBe(project.thesis?.assumptions.length);

    // The evidence graph gets every source with its excerpt, and whether its kind came from its address.
    const evidenceInput = graphs.calls[1].input;
    expect(evidenceInput.sources[0]).toHaveProperty("excerpt");
    expect(typeof evidenceInput.sources[0].kind_from_address).toBe("boolean");
    expect(evidenceInput.focus).toBeNull();
    // The reasoning graph gets the facts without their quotes.
    expect(graphs.calls[2].input.claims[0]).not.toHaveProperty("quotes");
  });

  it("drops a claim whose quote isn't in its source, even when the graph kept it", async () => {
    const graphs = new FakeGraphs({
      "crux-evidence": (out) => ({
        ...out,
        claims: [...out.claims, { ...out.claims[0], id: "C99", text: "Invented fact.", quotes: [{ source_id: "S1", text: "words that appear in no source at all" }] }],
      }),
    });
    const project = await runResearch(QUESTION, { reasoning: new MockReasoning(), search: new MockSearch(), graphs });
    expect(project.research!.claims.some((c) => c.id === "C99")).toBe(false);
    expect(project.audit[0].warnings.some((w) => w.includes("Dropped C99"))).toBe(true);
  });

  it("strips citations to records that don't exist", async () => {
    const graphs = new FakeGraphs({
      "crux-reason": (out) => ({ ...out, conclusion: { ...out.conclusion, key_supporting_claim_ids: [...out.conclusion.key_supporting_claim_ids, "C404"] } }),
    });
    const project = await runResearch(QUESTION, { reasoning: new MockReasoning(), search: new MockSearch(), graphs });
    expect(project.conclusion!.key_supporting_claim_ids).not.toContain("C404");
    expect(project.audit.find((a) => a.stage === "thesis")!.warnings.join(" ")).toContain("C404");
  });

  it("falls back to the sample data without the graphs when SERV runs out of credits", async () => {
    const graphs: GraphRunner = { run: async () => { throw new OutOfCredits("SERV", "balance too low"); } };
    const project = await runResearch(QUESTION, {
      reasoning: new MockReasoning(),
      search: new MockSearch(),
      graphs,
      fallback: { reasoning: new MockReasoning(), search: new MockSearch() },
    });
    expect(project.status).toBe("complete");
    expect(project.engine).toBeUndefined();
    expect(project.notice).toContain("SERV credits have run out");
  });
});
