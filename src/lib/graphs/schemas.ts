import { SERV_SOURCE_KINDS } from "../research/sources";

/**
 * Input and output schemas of Crux's four Graph Sharding graphs (docs/graphs). They are set
 * on each graph when it is created, so a run's input is never remapped by a model and its
 * answer always has the shape the code reads. `npm run graphs:schemas` writes them as JSON.
 */

type JsonSchema = Record<string, unknown>;

const str = (description?: string): JsonSchema => ({ type: "string", ...(description && { description }) });
const nullableStr: JsonSchema = { type: ["string", "null"] };
const int: JsonSchema = { type: "integer" };
const bool: JsonSchema = { type: "boolean" };
const strEnum = (values: readonly string[]): JsonSchema => ({ type: "string", enum: values });
const arr = (items: JsonSchema): JsonSchema => ({ type: "array", items });
const strs = arr(str());
/** The console requires every property in `required`; an optional one is nullable instead (sent as null). */
const orNull = (s: JsonSchema): JsonSchema => ({ ...s, type: [s.type as string, "null"] });
const obj = (properties: Record<string, JsonSchema>, nullable: string[] = []): JsonSchema => ({
  type: "object",
  additionalProperties: false,
  properties: Object.fromEntries(Object.entries(properties).map(([k, v]) => [k, nullable.includes(k) ? orNull(v) : v])),
  required: Object.keys(properties),
});

const CONFIDENCE = strEnum(["low", "medium", "high"]);
const KIND = strEnum(SERV_SOURCE_KINDS);
const CATEGORY = strEnum(["market_demand", "customers", "competition", "pricing", "adoption", "trends", "regulation", "risk", "other"]);
const STANCE = strEnum(["supports", "challenges", "neutral"]);
const SEVERITY = strEnum(["minor", "major", "critical"]);
const VERDICT = strEnum(["supported", "weakened", "contradicted", "unresolved"]);
const THESIS_VERDICT = strEnum(["strengthened", "survived", "weakened", "overturned"]);

const quote = obj({ source_id: str(), text: str() });
const checkedClaim = obj({
  id: str(),
  text: str(),
  source_ids: strs,
  category: CATEGORY,
  stance: STANCE,
  quotes: arr(quote),
  unmatched_numbers: strs,
});
/** What the reasoning graphs need of a fact: everything but its quotes. */
const factForReasoning = obj({ id: str(), text: str(), category: CATEGORY, stance: STANCE, source_ids: strs, unmatched_numbers: strs });
const sourceLabel = obj({ id: str(), kind: KIND, flags: strs });

const thesis = obj({
  statement: str(),
  confidence: CONFIDENCE,
  confidence_rationale: str(),
  assumptions: arr(obj({ id: str(), text: str(), supporting_claim_ids: strs })),
  supporting_claim_ids: strs,
  uncertainties: strs,
});
const challenge = obj({
  id: str(),
  kind: strEnum(["weak_assumption", "contradictory_evidence", "alternative_explanation", "risk", "missing_evidence"]),
  text: str(),
  target_assumption_ids: strs,
  claim_ids: strs,
  severity: SEVERITY,
});
const stressTest = obj({
  challenges: arr(challenge),
  failure_conditions: strs,
  missing_evidence: arr(obj({ question: str(), why_it_matters: str() })),
});
const assessment = obj({ assumption_id: str(), verdict: VERDICT, reasoning: str(), claim_ids: strs, challenge_ids: strs });
const thesisChange = obj({ from: str(), to: str(), reason: str(), claim_ids: strs, challenge_ids: strs });
const reevaluation = obj({
  assessments: arr(assessment),
  thesis_verdict: THESIS_VERDICT,
  revised_statement: str(),
  changes: arr(thesisChange),
  unresolved: strs,
});
const conclusion = obj({
  final_statement: str(),
  confidence: CONFIDENCE,
  confidence_rationale: str(),
  key_supporting_claim_ids: strs,
  key_challenging_claim_ids: strs,
  uncertainties: strs,
  next_validation_steps: arr(obj({ step: str(), resolves: str() })),
});
const statementAt = obj({ statement: str(), confidence: CONFIDENCE });
const whatChanged = obj({
  initial: statementAt,
  final: statementAt,
  verdict: THESIS_VERDICT,
  challenged: arr(obj({ challenge_id: str(), text: str(), severity: SEVERITY })),
  assumptions: arr(obj({ assumption_id: str(), text: str(), verdict: VERDICT, reasoning: str(), claim_ids: strs, challenge_ids: strs })),
  changes: arr(thesisChange),
  unresolved: strs,
});
const beforeAfter = obj({ before: int, after: int });

export const GRAPH_SCHEMAS = {
  "crux-plan": {
    input: obj(
      {
        question: str(),
        conclusion: str(),
        critiques: arr(obj({ dimension: str(), critique: str() })),
      },
      ["conclusion", "critiques"],
    ),
    output: obj({
      mode: strEnum(["new_question", "follow_up"]),
      queries: arr(obj({ text: str(), primary_pass: bool })),
      query_for_critique: strs,
      warnings: strs,
    }),
  },
  "crux-evidence": {
    input: obj(
      {
        question: str(),
        focus: str(),
        today: str(),
        first_claim_number: int,
        follow_up: bool,
        sources: arr(
          obj({
            id: str(),
            url: str(),
            title: str(),
            publisher: nullableStr,
            published_date: nullableStr,
            excerpt: str(),
            kind: KIND,
            kind_from_address: bool,
            flags: strs,
          }),
        ),
      },
      ["focus"],
    ),
    output: obj({
      evidence_status: strEnum(["balanced", "one_sided", "off_target", "empty"]),
      claims: arr(checkedClaim),
      sources: arr(sourceLabel),
      fact_check: obj({ extracted: int, dropped: int, merged: int, flagged: int }),
      warnings: strs,
    }),
  },
  "crux-reason": {
    input: obj({ question: str(), sources: arr(sourceLabel), claims: arr(factForReasoning) }),
    output: obj({
      route: strEnum(["stands", "qualified", "overturned", "insufficient"]),
      thesis,
      stress_test: stressTest,
      reevaluation,
      conclusion,
      what_changed: whatChanged,
      warnings: strs,
    }),
  },
  "crux-revise": {
    input: obj({
      question: str(),
      sources: arr(sourceLabel),
      claims: arr(factForReasoning),
      new_claim_ids: strs,
      thesis,
      stress_test: stressTest,
      reevaluation,
      conclusion,
      critiques: arr(obj({ dimension: str(), critique: str(), research_query: str() })),
    }),
    output: obj({
      responses: arr(
        obj({
          dimension: str(),
          critique: str(),
          research_query: str(),
          status: strEnum(["addressed", "partly_addressed", "not_addressed"]),
          response: str(),
          claim_ids: strs,
        }),
      ),
      conclusion,
      changes: arr(obj({ from: str(), to: str(), reason: str(), claim_ids: strs })),
      metrics: obj({
        facts: beforeAfter,
        facts_against: beforeAfter,
        flagged_figures: beforeAfter,
        strong_sources: beforeAfter,
        confidence: obj({ before: CONFIDENCE, after: CONFIDENCE }),
        critiques: obj({ total: int, addressed: int, partly: int, not_addressed: int }),
      }),
      confidence_tempered: bool,
      warnings: strs,
    }),
  },
} as const;

export type GraphName = keyof typeof GRAPH_SCHEMAS;
