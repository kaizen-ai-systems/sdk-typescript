import { createClient, KaizenError, type SQLDialect } from "@kaizen-ai-systems/sdk";

const client = createClient({ apiKey: process.env.KAIZEN_API_KEY, baseUrl: process.env.KAIZEN_API_BASE_URL });

async function main(): Promise<void> {
  const result = await client.akuma.query({
    // Set KAIZEN_DIALECT to mysql, snowflake or bigquery for another database.
    dialect: (process.env.KAIZEN_DIALECT ?? "postgres") as SQLDialect,
    prompt: "Top 10 customers by MRR last month",
    mode: "sql-only",
    sourceId: process.env.KAIZEN_SOURCE_ID,
  });

  if (result.error) {
    throw new Error(result.error);
  }

  console.log(result.sql);
}

main().catch((error) => {
  // Network failures and timeouts have no HTTP status.
  const status = error instanceof KaizenError && error.status ? ` (${error.status})` : "";
  console.error(`Query failed${status}: ${error.message}`);
  process.exit(1);
});
