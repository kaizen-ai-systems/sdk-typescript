// A read-only Enzan report. No database, routing changes or model calls.
import { createClient, KaizenError } from "@kaizen-ai-systems/sdk";

const usd = (amount: number) => `$${amount.toFixed(4)}`;

async function main() {
  const { KAIZEN_API_KEY: apiKey, KAIZEN_API_BASE_URL: baseUrl } = process.env;
  if (!apiKey) throw new Error("Set KAIZEN_API_KEY first.");
  const { enzan } = createClient({ apiKey, baseUrl });

  // Start with recorded spend. This covers a different window than savings.
  const spend = await enzan.costsByModel({ window: "7d" });
  console.log("Model spend over 7 days", usd(spend.total.costUsd));
  if (!spend.rows.length) console.log("No model usage recorded.");
  for (const row of spend.rows) {
    console.log(row.model, row.queries, "queries", usd(row.costUsd));
  }

  // Builder can read the configuration, but ignores it when serving queries.
  const routing = await enzan.routing();
  console.log("Routing setting", routing.enabled ? "enabled" : "disabled");
  console.log("Default model", routing.defaultModel);
  if (routing.enabled) {
    console.log("Simple", routing.simpleModel ?? routing.defaultModel);
    console.log("Moderate", routing.moderateModel ?? routing.defaultModel);
    console.log("Complex", routing.complexModel ?? routing.defaultModel);
    console.log("Routing applies only on Pro and Enterprise.");
  }

  // Compare actual spend with an estimate for the same traffic without routing.
  const savings = await enzan.routingSavings("30d");
  if (!savings.routedQueries) {
    console.log("No priced routed queries in 30 days. No savings to estimate.");
    return;
  }
  console.log("Priced routed queries in 30 days", savings.routedQueries, "of", savings.totalQueries);
  console.log("Actual cost of those routed queries", usd(savings.actualCostUsd));
  console.log("Estimated cost without routing", usd(savings.counterfactualCostUsd));
  console.log("Estimated savings", usd(savings.estimatedSavingsUsd));
}

main().catch((error) => {
  process.exitCode = 1;
  if (error instanceof KaizenError && [403, 404].includes(error.status ?? 0)) {
    console.error("Check your key and access to Enzan reports.", error.status);
  } else {
    console.error(error.message);
  }
});
