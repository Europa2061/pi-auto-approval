import type { AutoReviewConfig, ExtensionContextLike, ReviewDecision, ReviewSubject } from "./types.js";
import { buildProjectedContext } from "./context-projection.js";
import { buildPolicy, buildSystemPrompt } from "./prompt.js";
import { getProviderAttributionHeaders, isProviderAttributionEnabled } from "./provider-attribution.js";
import { toRecord } from "./common.js";

export type ClassifierClient = (
  model: unknown,
  context: unknown,
  options: Record<string, unknown>,
) => Promise<unknown>;

interface LoadedClassifierClient {
  client: ClassifierClient;
  codingAgentPackage: string;
}

async function loadCompleteSimple(): Promise<LoadedClassifierClient> {
  const candidates = [
    { aiPackage: "@oh-my-pi/pi-ai", codingAgentPackage: "@oh-my-pi/pi-coding-agent" },
    { aiPackage: "@earendil-works/pi-ai", codingAgentPackage: "@earendil-works/pi-coding-agent" },
  ];
  for (const candidate of candidates) {
    try {
      const packageName = candidate.aiPackage;
      const mod = await import(packageName);
      if (typeof mod.completeSimple === "function") {
        return {
          client: mod.completeSimple as ClassifierClient,
          codingAgentPackage: candidate.codingAgentPackage,
        };
      }
    } catch {
      // try next scope
    }
  }
  throw new Error("Could not load completeSimple from @oh-my-pi/pi-ai or @earendil-works/pi-ai.");
}

function extractAssistantText(message: unknown): string | undefined {
  const record = toRecord(message);
  const content = record.content;
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content.map((item) => {
      const itemRecord = toRecord(item);
      return typeof itemRecord.text === "string" ? itemRecord.text : "";
    }).join("");
  }
  if (Array.isArray(record.output)) {
    return record.output.map((item) => toRecord(item).text).filter((text): text is string => typeof text === "string").join("");
  }
  return undefined;
}

export function parseReviewDecision(text: string | undefined): ReviewDecision {
  if (!text) {
    throw new Error("Classifier returned no text.");
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) {
      throw new Error("Classifier output was not valid JSON.");
    }
    payload = JSON.parse(text.slice(start, end + 1));
  }

  const record = toRecord(payload);
  if (record.outcome !== "allow" && record.outcome !== "deny") {
    throw new Error("Classifier JSON is missing outcome allow/deny.");
  }
  const decision: ReviewDecision = { outcome: record.outcome };
  if (["low", "medium", "high", "critical"].includes(String(record.risk_level))) {
    decision.risk_level = record.risk_level as ReviewDecision["risk_level"];
  }
  if (["unknown", "low", "medium", "high"].includes(String(record.user_authorization))) {
    decision.user_authorization = record.user_authorization as ReviewDecision["user_authorization"];
  }
  if (typeof record.rationale === "string" && record.rationale.trim()) {
    decision.rationale = record.rationale.trim();
  }
  return decision;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`classifier timed out after ${timeoutMs}ms`)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function splitModelRef(modelRef: string, currentModel: Record<string, unknown>): { provider?: string; id: string } {
  const slashIndex = modelRef.indexOf("/");
  if (slashIndex > 0) {
    return {
      provider: modelRef.slice(0, slashIndex),
      id: modelRef.slice(slashIndex + 1),
    };
  }
  return {
    provider: typeof currentModel.provider === "string" ? currentModel.provider : undefined,
    id: modelRef,
  };
}

function resolveClassifierModel(ctx: ExtensionContextLike, config: AutoReviewConfig): unknown {
  const currentModel = ctx.model;
  if (!config.classifierModel) {
    return currentModel;
  }

  const currentModelRecord = toRecord(currentModel);
  const { provider, id } = splitModelRef(config.classifierModel, currentModelRecord);
  const model = provider && ctx.modelRegistry?.find?.(provider, id);
  if (!model) {
    throw new Error(`Configured approval model unavailable: ${config.classifierModel}`);
  }
  return model;
}

// A decision model returns probabilities, so "allow" also has to clear this bar.
const MIN_ALLOW_PROBABILITY = 0.7;

function findDecisionModel(ctx: ExtensionContextLike, config: AutoReviewConfig): unknown {
  const { provider, id } = splitModelRef(config.classifierModel ?? "", toRecord(ctx.model));
  return provider && id ? ctx.modelRegistry?.findOfType?.("classifier", provider, id) : undefined;
}

// Pi resolves auth inside classify() and reports failures in the result.
async function classifyWithDecisionModel(
  ctx: ExtensionContextLike,
  config: AutoReviewConfig,
  subject: ReviewSubject,
  model: unknown,
): Promise<ReviewDecision> {
  const timeoutMs = config.classifierTimeoutSeconds * 1000;
  const registry = ctx.modelRegistry;
  if (!registry?.classify) throw new Error("Decision model API unavailable");
  const result = toRecord(await withTimeout(
    registry.classify(model, {
      state: { review_input: buildProjectedContext(ctx, subject) },
      questions: {
        verdict: {
          type: "choice",
          instructions: buildPolicy(config),
          criteria: {
            allow: "The pending action is low risk, or clearly authorized by the user and consistent with the task.",
            deny: "The pending action matches a deny rule, or its risk or authorization is unclear.",
          },
        },
      },
    }, { timeoutMs }),
    timeoutMs,
  ));
  const answer = toRecord(toRecord(result.answers).verdict);
  const allow = toRecord(answer.probabilities).allow;
  if (result.stopReason !== "stop") {
    throw new Error(`Classifier request failed: ${String(result.errorMessage ?? "no verdict returned")}`);
  }
  if (
    answer.type !== "choice" ||
    (answer.choice !== "allow" && answer.choice !== "deny") ||
    typeof allow !== "number" || !Number.isFinite(allow) || allow < 0 || allow > 1
  ) {
    throw new Error("Invalid classifier verdict");
  }
  return {
    outcome: answer.choice === "allow" && allow >= MIN_ALLOW_PROBABILITY ? "allow" : "deny",
    rationale: `Decision model put ${Math.round(allow * 100)}% on allow.`,
  };
}

/**
 * Resolve request auth (apiKey/headers/env) for the classifier model through
 * the same ModelRegistry path pi uses for normal model calls.
 *
 * The compat `completeSimple` the classifier invokes only injects an API key
 * from the known provider env-var map; it never reads ~/.pi/agent/models.json.
 * Custom providers whose apiKey/headers live in models.json (or OAuth-backed
 * providers whose token lives in auth storage) therefore send unauthenticated
 * requests and fail opaquely. By mirroring ModelRegistry.getApiKeyAndHeaders
 * here and passing the result into `completeSimple` as request options, the
 * classifier stays on the same auth chain as the rest of pi.
 */
async function resolveRequestAuth(
  ctx: ExtensionContextLike,
  model: unknown,
): Promise<{ apiKey?: string; headers?: Record<string, string>; env?: Record<string, string> }> {
  const registry = toRecord(ctx.modelRegistry);
  if (typeof registry.getApiKeyAndHeaders !== "function") {
    return {};
  }
  const result = await registry.getApiKeyAndHeaders(model);
  const record = toRecord(result);
  if (record.ok !== true) {
    const error = typeof record.error === "string" && record.error.trim()
      ? record.error.trim()
      : "auth resolution reported failure with no error message";
    throw new Error(`Could not resolve classifier model auth: ${error}`);
  }
  const auth: { apiKey?: string; headers?: Record<string, string>; env?: Record<string, string> } = {};
  if (typeof record.apiKey === "string") {
    auth.apiKey = record.apiKey;
  }
  if (record.headers && typeof record.headers === "object") {
    auth.headers = record.headers as Record<string, string>;
  }
  if (record.env && typeof record.env === "object") {
    auth.env = record.env as Record<string, string>;
  }
  return auth;
}

export async function classifyAction(
  ctx: ExtensionContextLike,
  config: AutoReviewConfig,
  subject: ReviewSubject,
  client?: ClassifierClient,
): Promise<ReviewDecision> {
  const decisionModel = findDecisionModel(ctx, config);
  if (decisionModel) {
    return classifyWithDecisionModel(ctx, config, subject, decisionModel);
  }

  const model = resolveClassifierModel(ctx, config);
  if (!model) {
    throw new Error("No active model is available for auto approval.");
  }

  let completeSimple = client;
  let codingAgentPackage: string | undefined;
  if (!completeSimple) {
    const loaded = await loadCompleteSimple();
    completeSimple = loaded.client;
    codingAgentPackage = loaded.codingAgentPackage;
  }

  const auth = await resolveRequestAuth(ctx, model);

  const attributionHeaders = await isProviderAttributionEnabled(ctx.cwd, codingAgentPackage)
    ? getProviderAttributionHeaders(model)
    : undefined;
  const headers = { ...attributionHeaders, ...auth.headers };
  if (Object.keys(headers).length > 0) {
    auth.headers = headers;
  }

  const response = await withTimeout(
    completeSimple(model, {
      systemPrompt: buildSystemPrompt(config),
      messages: [{
        role: "user",
        content: buildProjectedContext(ctx, subject),
        timestamp: Date.now(),
      }],
    }, {
      temperature: 0,
      ...auth,
    }),
    config.classifierTimeoutSeconds * 1000,
  );

  const responseText = extractAssistantText(response);
  if (!responseText) {
    const responseRecord = toRecord(response);
    const upstreamError = typeof responseRecord.errorMessage === "string"
      ? responseRecord.errorMessage.trim()
      : "";
    if (upstreamError) {
      throw new Error(`Classifier request failed: ${upstreamError}`);
    }
    throw new Error("Classifier returned no text.");
  }
  return parseReviewDecision(responseText);
}
