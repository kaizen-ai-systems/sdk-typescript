// Ask Kai about the hosted Orders Sample. No database setup needed.
import * as crypto from "node:crypto";
import { createInterface } from "node:readline/promises";
import { createClient, KaizenError } from "@kaizen-ai-systems/sdk";

// Read one line. If stdin ends first (Ctrl-D or a closed pipe), fail with a
// message. Without the close listener the program would exit silently with 0.
async function ask(prompt: string): Promise<string> {
  const input = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await new Promise<string>((resolve, reject) => {
      input.once("close", () => reject(new Error("No choice entered. Run again and choose a number.")));
      input.question(prompt).then(resolve, reject);
    });
  } finally {
    input.close();
  }
}

async function main() {
  const { KAIZEN_API_KEY: apiKey, KAIZEN_API_BASE_URL: baseUrl } = process.env;
  if (!apiKey) throw new Error("Set KAIZEN_API_KEY first.");
  const { akuma } = createClient({ apiKey, baseUrl });

  // Reopening the sample returns the same source. Always pass its ID.
  const { sourceId } = await akuma.createSampleSource();
  if (!sourceId) throw new Error("Orders Sample returned no source ID.");
  let reply = await akuma.queryInteractive({
    sourceId,
    dialect: "postgres",
    prompt: "What is the total for completed orders?",
    mode: "sql-and-results",
  });

  // Ask the person who knows what they meant. Never guess the first option.
  while (reply.status === "needs_clarification") {
    const question = reply.clarification;
    if (!question) throw new Error("Missing clarification.");
    console.log(question.question);
    question.options.forEach((option, i) => console.log(i + 1, option.label));
    const choice = Number(await ask("Choose a number: "));
    const option = question.options[choice - 1];
    if (!option) throw new Error("Choose one of the listed options.");
    // Retry the same selection with this same key if the response is lost.
    const selection = {
      clarificationToken: question.clarificationToken,
      optionId: option.id,
      idempotencyKey: crypto.randomUUID(),
    };
    try {
      reply = await akuma.consumeClarification(selection);
    } catch (error) {
      if (!(error instanceof KaizenError)) throw error;
      if (error.code !== "NETWORK" && error.code !== "TIMEOUT") throw error;
      reply = await akuma.consumeClarification(selection);
    }
  }

  switch (reply.status) {
    case "completed":
      console.log(reply.result?.sql);
      console.table(reply.result?.rows ?? []);
      if (reply.provenance) {
        const { provenanceFidelity, tables } = reply.provenance;
        console.log("Provenance", provenanceFidelity, tables);
      }
      break;
    case "abstained":
      console.log("Kai could not prove an answer.", reply.code ?? "");
      break;
    case "rejected":
      console.log("Kai rejected this question. Try rephrasing it.");
      break;
    default:
      console.log("Unknown status. No answer shown.");
  }
}

main().catch((error) => {
  process.exitCode = 1;
  if (error instanceof KaizenError && error.status === 503) {
    console.error("Orders Sample is unavailable. Check that the sample database is configured.");
  } else if (error instanceof KaizenError && [403, 404].includes(error.status ?? 0)) {
    console.error("Check your dashboard key and access to Orders Sample.", error.status);
  } else {
    console.error(error.message);
  }
});
