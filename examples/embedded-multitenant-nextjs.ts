// Embedded multi-tenant Kai, end to end: one backend route that lets a signed-in
// customer ask questions about their own organization's data only.
//
// Written for the Next.js App Router: save it as app/api/ask-kai/route.ts. The
// same POST function works in any Node 20+ Web Fetch handler. Remix and
// Cloudflare Workers need their framework adapter and env bindings instead.
// First set a tenant policy on your PostgreSQL source once (see the README).
import { createClient, KaizenError, KaizenRateLimitError } from "@kaizen-ai-systems/sdk";

// Replace with your auth library's server-side session lookup: return the
// signed-in user's organization, or null when signed out. As written it
// returns null, so every request is refused with 401 until you wire it in.
const tenantIdFromSession: (request: Request) => Promise<string | null> = async () => null;

const json = (body: unknown, status = 200): Response =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(request: Request): Promise<Response> {
  // 1. The tenant comes from your verified server-side session. Never trust a
  //    tenantId sent by the client in the body, the query string or a header.
  const tenantId = await tenantIdFromSession(request);
  if (!tenantId) return json({ error: "Sign in to ask Kai." }, 401);

  const body = (await request.json().catch(() => null)) as { prompt?: unknown } | null;
  const prompt = typeof body?.prompt === "string" ? body.prompt.trim() : "";
  if (!prompt) return json({ error: "Enter a question." }, 400);

  // 2. The owner key and source ID stay in server env. The browser never sees them.
  const { KAIZEN_API_KEY: apiKey, KAIZEN_SOURCE_ID: sourceId } = process.env;
  if (!apiKey || !sourceId) return json({ error: "Kai is not configured." }, 500);

  try {
    // Mint a short-lived kzt_v1. token bound to this one tenant and source.
    // (For a schema_per_tenant policy, pass tenantSchema instead of tenantValue.)
    const baseUrl = process.env.KAIZEN_API_BASE_URL;
    const owner = createClient({ apiKey, baseUrl });
    const minted = await owner.akuma.mintTenantToken(sourceId, { tenantValue: tenantId, ttlSeconds: 300 });

    // 3. Ask with the tenant token only. It fixes the source and the tenant,
    //    so send no sourceId and no guardrails.
    const kai = createClient({ apiKey: minted.token, baseUrl });
    const reply = await kai.akuma.queryInteractive({ dialect: "postgres", prompt, mode: "sql-and-results" });

    // 4. Branch on status. Only `completed` with a verified receipt carries an answer.
    switch (reply.status) {
      case "completed":
        // Fail closed: without the server's proof of tenant isolation, show nothing.
        if (reply.tenantScope?.verified !== true) break;
        return json({
          status: "completed",
          sql: reply.result?.sql ?? "", // optional: omit sql if your UI does not display generated SQL
          rows: reply.result?.rows ?? [],
          // Meanings the server proved the SQL used. Send display fields only:
          // who confirmed a meaning, when, and its record IDs stay on the server.
          confirmedSemantics: (reply.confirmedSemantics ?? []).map(
            ({ sourceTable, sourceColumn, proofKind }) => ({ sourceTable, sourceColumn, proofKind }),
          ),
          tenantScope: reply.tenantScope, // value-free proof receipt of tenant isolation
        });
      case "abstained":
        // Fail closed: Kai could not prove an answer, so present none.
        // tenant_scope_unproven means it could not prove the SQL stays inside this tenant.
        return json({ status: "abstained", tenantScopeUnproven: reply.code === "tenant_scope_unproven" });
      case "needs_clarification":
        // Carries question, options, clarificationToken and expiresAt. To answer,
        // mint a token for the same tenant and call kai.akuma.consumeClarification({
        // clarificationToken, optionId, idempotencyKey }). A retry resends the same key.
        return json({ status: "needs_clarification", clarification: reply.clarification });
      case "rejected":
        // A rejected result's SQL and error text are unverified and can name
        // your schema. Never forward or log them. Log the status alone.
        console.warn("ask-kai: rejected");
        return json({ status: "rejected", error: "Kai could not answer that question." });
    }
    // Statuses are extensible. Treat an unknown one, or a completed reply
    // without a verified receipt, as no answer.
    return json({ status: "unsupported", error: "Kai could not answer that question." });
  } catch (error) {
    // Log only the HTTP status and request ID. Error messages can name your
    // schema, so keep them out of logs and out of the response.
    if (error instanceof KaizenError) console.error("ask-kai: request failed", error.status, error.requestId);
    const status = error instanceof KaizenRateLimitError ? 429 : 502;
    return json({ error: "Kai is unavailable. Try again shortly." }, status);
  }
}
