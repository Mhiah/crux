import OpenAI from "openai";
import { isCreditStatus, OutOfCredits } from "../credits";
import { SERV_BASE_URL } from "../reasoning/serv";
import type { GraphName } from "./schemas";

/**
 * Crux's four Graph Sharding graphs (docs/graphs). A graph is called like a model on SERV's
 * Responses endpoint, with its gr_ id as the model name and the run input as JSON in
 * `instructions`. Each graph has a custom output schema, so the answer is always that shape.
 */

export const GRAPH_ENV: Record<GraphName, string> = {
  "crux-plan": "CRUX_GRAPH_PLAN",
  "crux-evidence": "CRUX_GRAPH_EVIDENCE",
  "crux-reason": "CRUX_GRAPH_REASON",
  "crux-revise": "CRUX_GRAPH_REVISE",
};

export type GraphIds = Record<GraphName, string>;

/** The gr_ ids from the environment, or null unless all four are set. */
export function graphIdsFromEnv(env: Record<string, string | undefined> = process.env): GraphIds | null {
  const entries = Object.entries(GRAPH_ENV).map(([name, key]) => [name, env[key]?.trim() ?? ""] as const);
  if (entries.some(([, id]) => !/^gr_\w+$/.test(id))) return null;
  return Object.fromEntries(entries) as GraphIds;
}

/** One finished graph run: its answer and the ids that find it in the console's Runs panel. */
export type GraphRun<T> = { output: T; graph: GraphName; graph_id: string; run_id: string | null; duration_ms: number };

export interface GraphRunner {
  run<T>(graph: GraphName, input: unknown): Promise<GraphRun<T>>;
}

type ResponsesClient = Pick<OpenAI, "responses">;

export class ServGraphs implements GraphRunner {
  private client: ResponsesClient;

  constructor(apiKey: string, private ids: GraphIds, client?: ResponsesClient) {
    // A run makes several model calls in a row, so it takes longer than one completion.
    // No automatic retry: a second crux-reason run would not fit in Vercel's 300-second limit,
    // and the request would be cut off with no error shown.
    this.client = client ?? new OpenAI({ apiKey, baseURL: SERV_BASE_URL, timeout: 280_000, maxRetries: 0 });
  }

  async run<T>(graph: GraphName, input: unknown): Promise<GraphRun<T>> {
    const graphId = this.ids[graph];
    const started = Date.now();
    try {
      const { data, response } = await this.client.responses
        .create({ model: graphId, instructions: JSON.stringify(input) })
        .withResponse();
      const runId = response.headers.get("x-openserv-request-id");
      const text = data.output_text;
      if (!text) throw new Error(`The ${graph} graph returned no answer${runId ? ` (run ${runId})` : ""}.`);
      let output: T;
      try {
        output = JSON.parse(text) as T;
      } catch {
        throw new Error(`The ${graph} graph returned invalid JSON${runId ? ` (run ${runId})` : ""}.`);
      }
      return { output, graph, graph_id: graphId, run_id: runId, duration_ms: Date.now() - started };
    } catch (err) {
      if (err instanceof OpenAI.APIError) {
        if (isCreditStatus(err.status, err.message)) throw new OutOfCredits("SERV", err.message);
        const hint =
          err.status === 404 ? " The graph id is wrong or the graph was regenerated; update " + GRAPH_ENV[graph] + "."
          : err.status === 409 ? " The graph needs regenerating in the console."
          : err.status === 502 ? " A step failed; open the run in the graph's Runs panel to see which."
          : "";
        throw new Error(`The ${graph} graph failed (${err.status}): ${err.message}.${hint}`);
      }
      throw err;
    }
  }
}
