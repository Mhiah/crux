/**
 * Writes the input and output JSON schemas of Crux's four graphs to docs/graphs/schemas.
 * They are pasted into the console when a graph is created, so every run's input and answer
 * have the exact shapes the code expects.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { GRAPH_SCHEMAS } from "../src/lib/graphs/schemas";

mkdirSync("docs/graphs/schemas", { recursive: true });
for (const [name, { input, output }] of Object.entries(GRAPH_SCHEMAS)) {
  writeFileSync(`docs/graphs/schemas/${name}.input.json`, JSON.stringify(input, null, 2) + "\n");
  writeFileSync(`docs/graphs/schemas/${name}.output.json`, JSON.stringify(output, null, 2) + "\n");
}
console.log(`Wrote schemas for ${Object.keys(GRAPH_SCHEMAS).join(", ")}.`);
