import { searchSources, type CollectOptions } from "../research/collect";
import type { SearchProvider } from "../research/search";
import { knownKind, SERV_SOURCE_KINDS, sourceFlags, type SourceKind } from "../research/sources";
import { quoteFound, unmatchedNumbers } from "../research/verify";
import type { Claim, Research, Source } from "../types";
import type { GraphRun, GraphRunner } from "./client";

/**
 * Research on Graph Sharding. crux-plan decides the searches, Crux runs them (graph steps
 * can't reach the network) and picks the sources in code, and crux-evidence extracts the
 * facts and fact-checks them in its script steps. Crux then checks every quote again here,
 * so a faulty step can never put words in a source's mouth.
 */

export type PlanOutput = {
  mode: "new_question" | "follow_up";
  queries: { text: string; primary_pass: boolean }[];
  query_for_critique: string[];
  warnings: string[];
};

export type EvidenceOutput = {
  evidence_status: "balanced" | "one_sided" | "off_target" | "empty";
  claims: Claim[];
  sources: { id: string; kind: SourceKind; flags: string[] }[];
  fact_check: { extracted: number; dropped: number; merged: number; flagged: number };
  warnings: string[];
};

export type GraphRunInfo = Omit<GraphRun<unknown>, "output">;
export const runInfo = (run: GraphRun<unknown>): GraphRunInfo => ({ graph: run.graph, graph_id: run.graph_id, run_id: run.run_id, duration_ms: run.duration_ms });

export type GraphCollectResult = {
  research: Research;
  warnings: string[];
  runs: GraphRunInfo[];
  evidence_status: EvidenceOutput["evidence_status"] | null;
};

export type FollowUpPlan = { conclusion: string; critiques: { dimension: string; critique: string }[] };

export async function planOnGraphs(graphs: GraphRunner, question: string, followUp?: FollowUpPlan) {
  return graphs.run<PlanOutput>("crux-plan", {
    question,
    conclusion: followUp?.conclusion ?? null,
    critiques: followUp?.critiques ?? null,
  });
}

const today = () => new Date().toISOString().slice(0, 10);
const VALID_KINDS = new Set<string>(SERV_SOURCE_KINDS);

/**
 * Plans (unless options.queries is given), searches, and fact-checks on the graphs. Mirrors
 * collectResearch's options, so follow-up research works the same way on either path.
 */
export async function collectOnGraphs(
  question: string,
  graphs: GraphRunner,
  search: SearchProvider,
  options: CollectOptions & { followUp?: boolean } = {},
): Promise<GraphCollectResult> {
  const warnings: string[] = [];
  const runs: GraphRunInfo[] = [];

  let queries: string[];
  let primaryPass: number;
  if (options.queries) {
    queries = [...new Set(options.queries.map((q) => q.trim()).filter(Boolean))];
    primaryPass = queries.length;
  } else {
    const plan = await planOnGraphs(graphs, question);
    runs.push(runInfo(plan));
    warnings.push(...plan.output.warnings);
    queries = [...new Set(plan.output.queries.map((q) => q.text.trim()).filter(Boolean))];
    // The plan puts its primary-pass queries first.
    primaryPass = plan.output.queries.filter((q) => q.primary_pass).length;
    if (queries.length === 0) throw new Error("The crux-plan graph planned no searches.");
  }

  const empty = (): GraphCollectResult => ({
    research: { queries, sources: [], claims: [], fact_check: { extracted: 0, dropped: 0, merged: 0, flagged: 0 } },
    warnings,
    runs,
    evidence_status: null,
  });

  const sources = await searchSources(queries, primaryPass, search, options, warnings);
  if (!sources) return empty();

  const evidence = await graphs.run<EvidenceOutput>("crux-evidence", {
    question,
    focus: options.focus ?? null,
    today: today(),
    first_claim_number: options.firstClaimNumber ?? 1,
    follow_up: options.followUp ?? false,
    sources: sources.map((s) => ({
      id: s.id,
      url: s.url,
      title: s.title,
      publisher: s.publisher,
      published_date: s.published_date,
      excerpt: s.excerpt,
      kind: s.kind,
      kind_from_address: knownKind(s.url) !== null,
      flags: s.flags,
    })),
  });
  runs.push(runInfo(evidence));
  const out = evidence.output;
  warnings.push(...out.warnings);

  // The graph labels sites the address list doesn't know; Crux recomputes their flags itself.
  const byId = new Map(sources.map((s) => [s.id, s]));
  for (const label of out.sources) {
    const source = byId.get(label.id);
    if (!source || knownKind(source.url) || !VALID_KINDS.has(label.kind)) continue;
    source.kind = label.kind;
    source.flags = sourceFlags(source.kind, source.published_date);
  }

  const claims = recheckClaims(out.claims, byId, warnings);
  const removed = out.claims.length - claims.length;
  if (claims.length === 0 && !options.allowEmpty) throw new Error("No claims could be verified against the sources.");

  return {
    research: {
      queries,
      sources,
      claims,
      fact_check: {
        extracted: out.fact_check.extracted,
        dropped: out.fact_check.dropped + removed,
        merged: out.fact_check.merged,
        flagged: claims.filter((c) => c.unmatched_numbers.length).length,
      },
    },
    warnings,
    runs,
    evidence_status: out.evidence_status,
  };
}

/**
 * The graph's script already checked every quote; this repeats the check with Crux's own
 * code, keeps only quotes found in their source, and recounts the unmatched figures.
 */
export function recheckClaims(claims: Claim[], sources: Map<string, Source>, warnings: string[]): Claim[] {
  const kept: Claim[] = [];
  const ids = new Set<string>();
  for (const c of claims) {
    if (ids.has(c.id)) {
      warnings.push(`The evidence graph returned ${c.id} twice; kept the first.`);
      continue;
    }
    const quotes = (c.quotes ?? []).filter((q) => {
      const source = sources.get(q.source_id);
      return source !== undefined && quoteFound(q.text, source.excerpt);
    });
    if (quotes.length === 0) {
      warnings.push(`Dropped ${c.id}: none of its quotes is in its sources' text (rechecked by Crux).`);
      continue;
    }
    if (quotes.length < (c.quotes ?? []).length) warnings.push(`${c.id}: removed quotes that aren't in their source's text (rechecked by Crux).`);
    ids.add(c.id);
    kept.push({
      ...c,
      quotes,
      source_ids: [...new Set(quotes.map((q) => q.source_id))],
      unmatched_numbers: unmatchedNumbers(c.text, quotes.map((q) => q.text)),
    });
  }
  return kept;
}
