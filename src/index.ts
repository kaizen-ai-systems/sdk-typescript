// @kaizen-ai-systems/sdk - Official TypeScript SDK for Kaizen AI Systems
// Products: Akuma (NL→SQL) | Enzan (GPU Cost) | Sōzō (Synthetic Data)

import { KaizenClient } from "./client";
import type { KaizenConfig } from "./core/config";

export type { KaizenConfig } from "./core/config";
export { KaizenAuthError, KaizenError, KaizenRateLimitError } from "./core/errors";

export type {
  AkumaCurationInput,
  AkumaCurationRule,
  AkumaCurationResponse,
  AkumaCreateSavedQueryRequest,
  AkumaUpdateSavedQueryRequest,
  AkumaVerifySavedQueryRequest,
  AkumaRunSavedQueryRequest,
  AkumaSavedQuery,
  AkumaSavedQueriesResponse,
  AkumaSavedQueryRun,
  AkumaCreateAlertRequest,
  AkumaUpdateAlertRequest,
  AkumaEvaluateAlertRequest,
  AkumaAlertRule,
  AkumaAlertsResponse,
  AkumaAlertEvent,
  AkumaAlertEventsResponse,
  AkumaInteractiveQueryRequest,
  AkumaClarification,
  AkumaClarificationOption,
  AkumaInteractiveConsumeRequest,
  AkumaMetric,
  AkumaMetricRecipe,
  AkumaMetricFilter,
  AkumaMetricFieldStatus,
  AkumaMetricCandidate,
  AkumaMetricDefinition,
  AkumaMetricActive,
  AkumaMetricMonth,
  AkumaMetricReadBack,
  AkumaMetricReadBackField,
  AkumaCreateMetricDefinitionRequest,
  AkumaCreateMetricDefinitionResponse,
  AkumaListMetricDefinitionsResponse,
  AkumaForgetMetricDefinitionResponse,
  AkumaMetricCodeError,
  AkumaConfirmedSemantic,
  AkumaConfirmedDecodeColumn,
  AkumaConfirmedDecodeDrift,
  AkumaConfirmedDecodeTarget,
  AkumaConfirmedDecodeSelection,
  AkumaConfirmedDecodeDigests,
  AkumaConfirmedDecodeCheck,
  AkumaConfirmedDecodeWarning,
  AkumaSuggestConfirmedDecodesRequest,
  AkumaSuggestConfirmedDecodesResponse,
  AkumaSuggestedLookupCandidate,
  AkumaSuggestedInlineCandidate,
  AkumaCheckConfirmedDecodeRequest,
  AkumaCheckConfirmedDecodeCompatibleResponse,
  AkumaCheckConfirmedDecodeRefusedResponse,
  AkumaCheckConfirmedDecodeUnknownResponse,
  AkumaCheckConfirmedDecodeResponse,
  AkumaConfirmConfirmedDecodeRequest,
  AkumaRevokeConfirmedDecodeRequest,
  AkumaConfirmedDecodeSummary,
  AkumaConfirmedDecodeMutationResponse,
  AkumaActiveConfirmedDecode,
  AkumaListConfirmedDecodesResponse,
  AkumaConfirmedDecodeCodeError,
  AkumaColumn,
  AkumaExplainResponse,
  AkumaForeignKey,
  AkumaExecuteVerifiedOptions,
  AkumaMySqlConnectionLike,
  AkumaMySqlPoolLike,
  AkumaPgClientLike,
  AkumaVerifiedExecutor,
  AkumaPgPoolLike,
  AkumaPgQueryResultLike,
  AkumaVerifiedTxRunner,
  AkumaInteractiveQueryResponse,
  AkumaTenantPolicyInput,
  AkumaSourceTenantPolicy,
  AkumaTenantTokenRequest,
  AkumaTenantTokenResponse,
  AkumaListUnansweredQuestionsRequest,
  AkumaUnansweredQuestion,
  AkumaUnansweredQuestionsResponse,
  AkumaTenantScopeReceipt,
  AkumaInteractiveQueryStatus,
  AkumaQueryRequest,
  AkumaQueryResponse,
  AkumaCreateSourceRequest,
  AkumaSchemaRequest,
  AkumaSchemaResponse,
  AkumaSource,
  AkumaSourceAdmissionMode,
  AkumaSourceMutationResponse,
  AkumaSourcesResponse,
  AkumaSourceStatus,
  AkumaTable,
  Guardrails,
  LiveAkumaDialect,
  QueryMode,
  SQLDialect,
} from "./types/akuma";

export type {
  AlertType,
  CreatableAlertType,
  EnzanAlert,
  EnzanCreateAlertRequest,
  EnzanAlertDelivery,
  EnzanAlertEndpoint,
  EnzanAlertEndpointCreateRequest,
  EnzanAlertEndpointMutationResponse,
  EnzanAlertEvent,
  EnzanBurnResponse,
  EnzanGPUDeploymentClass,
  EnzanGPUInterconnectClass,
  EnzanGPUOffer,
  EnzanGPUOfferUpsertPayload,
  EnzanGPUPricing,
  EnzanGPUPricingMutationResponse,
  EnzanGPUPricingUpsertRequest,
  EnzanLLMOffer,
  EnzanLLMOfferUpsertPayload,
  EnzanLLMPricing,
  EnzanLLMPricingMutationResponse,
  EnzanLLMPricingUpsertRequest,
  EnzanPricingOfferUpsertRequest,
  EnzanPricingOfferUpsertResponse,
  EnzanPricingProvider,
  EnzanPricingProviderKind,
  EnzanPricingRankingMode,
  EnzanPricingRefreshKind,
  EnzanPricingRefreshLogEntry,
  EnzanPricingRefreshStatus,
  EnzanPricingRefreshTriggerResponse,
  EnzanPricingSourceType,
  EnzanLiveOfferFilter,
  EnzanPricingSearchRequest,
  EnzanPricingSearchResponse,
  EnzanPricingSearchResult,
  EnzanPricingTrustStatus,
  EnzanRoutingConfig,
  EnzanRoutingConfigMutationResponse,
  EnzanRoutingConfigUpsertRequest,
  EnzanRoutingSavingsBreakdown,
  EnzanRoutingSavingsResponse,
  EnzanModelCategoryBreakdown,
  EnzanModelCostRequest,
  EnzanModelCostResponse,
  EnzanModelCostRow,
  EnzanOptimizeRequest,
  EnzanOptimizeResponse,
  EnzanChatRequest,
  EnzanChatResponse,
  EnzanSuggestedAction,
  EnzanRecommendation,
  EnzanRecommendationType,
  EnzanResource,
  EnzanSummaryRequest,
  EnzanSummaryResponse,
  EnzanSummaryRow,
  GroupByDimension,
  TimeWindow,
} from "./types/enzan";

export type {
  CorrelationType,
  SozoColumnStats,
  SozoGenerateRequest,
  SozoGenerateResponse,
  SozoSchema,
  SozoSchemaInfo,
} from "./types/sozo";

export { AkumaClient, isAkumaCheckDataCompatible, isAkumaCheckRefused } from "./clients/akuma";
export { EnzanClient } from "./clients/enzan";
export { SozoClient } from "./clients/sozo";
export { KaizenClient } from "./client";
export type { HealthResponse } from "./client";

const defaultClient = new KaizenClient();

export const akuma = defaultClient.akuma;
export const enzan = defaultClient.enzan;
export const sozo = defaultClient.sozo;

export function setApiKey(key: string): void {
  defaultClient.setApiKey(key);
}

export function setBaseUrl(url: string): void {
  defaultClient.setBaseUrl(url);
}

export function createClient(config: KaizenConfig): KaizenClient {
  return new KaizenClient(config);
}

export default defaultClient;
