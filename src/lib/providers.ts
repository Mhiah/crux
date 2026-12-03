import { MockReasoning, MockSearch } from "./mock/providers";
import type { ReasoningProvider } from "./reasoning/provider";
import { ServProvider } from "./reasoning/serv";
import { TavilySearch, type SearchProvider } from "./research/search";
import { graphIdsFromEnv, ServGraphs, type GraphRunner } from "./graphs/client";

/**
 * Live when keys are present, mock otherwise (or when CRUX_MOCK=1), so the whole
 * pipeline and UI can be developed and demoed offline. Mock runs are labelled as such.
 */
export function getProviders(): { reasoning: ReasoningProvider; search: SearchProvider; graphs?: GraphRunner } {
  const forceMock = process.env.CRUX_MOCK === "1";
  const servKey = process.env.SERV_API_KEY?.trim();
  const tavilyKey = process.env.TAVILY_API_KEY?.trim();
  const live = !forceMock && !!servKey && !!tavilyKey;
  // Graph Sharding runs only when all four graph ids are set (docs/graphs); CRUX_GRAPHS=0 turns it off.
  const graphIds = live && process.env.CRUX_GRAPHS !== "0" ? graphIdsFromEnv() : null;
  return {
    reasoning: !forceMock && servKey ? new ServProvider(servKey) : new MockReasoning(),
    search: !forceMock && tavilyKey ? new TavilySearch(tavilyKey) : new MockSearch(),
    ...(graphIds && servKey ? { graphs: new ServGraphs(servKey, graphIds) } : {}),
  };
}
