import { KaizenError } from "../core/errors";
import type {
  AkumaClarification,
  AkumaClarificationRef,
  AkumaFollowUp,
  AkumaInteractiveQueryRequest,
  AkumaInteractiveQueryResponse,
} from "../types/akuma";

// Invariants:
//  1. The API keeps nothing between two tenant turns. The helpers only copy what
//     the caller kept into the next request, and send nothing themselves.
//  2. A kzc_v1. token never reaches the stateful consume call, and no other token
//     reaches a stateless answer.
//  3. A clarification that does not have the full form is refused at parse, so a
//     caller never shows a choice that it cannot name.

const STATELESS_TOKEN = /^kzc_v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const IDENTIFIER = "[A-Za-z_][A-Za-z0-9_]{0,62}";
const NAME = new RegExp(`^${IDENTIFIER}$`);
const QUALIFIED = new RegExp(`^${IDENTIFIER}\\.${IDENTIFIER}$`);
const MEASURE = /^[a-z][a-z0-9_]{0,47}$/;
const CODE = /^(?!.*--)[A-Za-z0-9_.:+-](?:[A-Za-z0-9_.:+ -]{0,62}[A-Za-z0-9_.:+-])?$/;

const invalid = (message: string): KaizenError => new KaizenError(message, undefined, "INVALID_REQUEST");

const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

/** Whether a token belongs to a stateless clarification. */
export function isStatelessToken(token: string): boolean {
  return token.trim().startsWith("kzc_v1.");
}

/** Whether a reference has exactly the members of its kind. A member that this
 * version does not know is ignored. */
function validReference(value: unknown): value is AkumaClarificationRef {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const { kind, tenantSchema, ...members } = value as Record<string, unknown>;
  const { table, column, code, name } = Object.fromEntries(
    ["table", "column", "code", "name"].map(member => [member, members[member] ?? ""]));
  if (![table, column, code, name].every(member => typeof member === "string") ||
      typeof (tenantSchema ?? false) !== "boolean") return false;
  if (kind === "measure") return MEASURE.test(name as string) && !tenantSchema && !table && !column && !code;
  if (name || !(tenantSchema ? NAME : QUALIFIED).test(table as string)) return false;
  switch (kind) {
    case "table": return !column && !code;
    case "column":
    case "time_column": return NAME.test(column as string) && !code;
    case "enum_value": return NAME.test(column as string) && CODE.test(code as string);
    default: return false;
  }
}

/** Whether a clarification that the interactive parser accepted is an ordinary
 * one, or a stateless one in its full form. */
export function validStatelessForm({ kind, clarificationToken, options }: AkumaClarification): boolean {
  if (kind !== "tenant_stateless" && !isStatelessToken(clarificationToken)) return true;
  return kind === "tenant_stateless" && STATELESS_TOKEN.test(clarificationToken) && options.length <= 3 &&
    options.every(option => validReference(option.ref));
}

/** The followUp of a request that refers to an earlier answer. Pass a completed
 * reply that has a receipt, unchanged, and the question that it answered. */
export function followUpFrom(reply: AkumaInteractiveQueryResponse, question: string): AkumaFollowUp {
  if (reply?.status !== "completed" || !text(reply.result?.sql)) {
    throw invalid("Expected a completed reply with SQL");
  }
  if (!text(reply.receipt)) {
    throw invalid('The reply has no receipt. Ask the first question with receipts: "signed"');
  }
  if (!text(question)) throw invalid("Expected the question that the reply answered");
  return { priorQuestion: question, priorSql: reply.result.sql, receipt: reply.receipt };
}

/** The request that answers a stateless clarification: the original request again,
 * with the choice in place of clarifications. Send it with queryInteractive. It is
 * a second billed question. */
export function answerClarification(
  request: AkumaInteractiveQueryRequest, reply: AkumaInteractiveQueryResponse, optionId: string,
): AkumaInteractiveQueryRequest {
  if (!text(request?.prompt)) throw invalid("Expected the request that led to the clarification");
  const clarification = reply?.status === "needs_clarification" ? reply.clarification : undefined;
  if (!clarification || !text(clarification.clarificationToken)) {
    throw invalid("Expected a reply that needs a clarification");
  }
  if (!isStatelessToken(clarification.clarificationToken)) {
    throw invalid("This clarification is stored by Kaizen. Answer it with consumeClarification");
  }
  if (!clarification.options.some(({ id }) => id === optionId)) {
    throw invalid("optionId is not an option of this clarification");
  }
  const answer: AkumaInteractiveQueryRequest = {
    ...request, clarificationReply: { token: clarification.clarificationToken, optionId },
  };
  delete answer.clarifications;
  return answer;
}
