import type { AutoReviewConfig, ExtensionContextLike, ReviewDecision, ReviewSubject } from "./types.js";
import { buildProjectedContext } from "./context-projection.js";
import { buildSystemPrompt } from "./prompt.js";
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
  const registry = toRecord(ctx.modelRegistry);
  if (provider && typeof registry.find === "function") {
    const found = registry.find(provider, id);
    if (found) {
      return found;
    }
  }

  return provider
    ? { ...currentModelRecord, provider, id }
    : { ...currentModelRecord, id };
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

const temperatureUnsupportedModels = new Set<string>();

function getModelTemperatureKey(model: unknown): string | undefined {
  const record = toRecord(model);
  const id = typeof record.id === "string" && record.id ? record.id : undefined;
  if (!id) {
    return undefined;
  }
  const provider = typeof record.provider === "string" && record.provider ? record.provider : "";
  return `${provider}/${id}`;
}

function supportsTemperature(model: unknown): boolean {
  const record = toRecord(model);
  if (toRecord(record.compat).supportsTemperature === false) {
    return false;
  }
  const key = getModelTemperatureKey(model);
  return !key || !temperatureUnsupportedModels.has(key);
}

function isTemperatureError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /temperature/i.test(message);
}

export async function classifyAction(
  ctx: ExtensionContextLike,
  config: AutoReviewConfig,
  subject: ReviewSubject,
  client?: ClassifierClient,
): Promise<ReviewDecision> {
  let completeSimple = client;
  let codingAgentPackage: string | undefined;
  if (!completeSimple) {
    const loaded = await loadCompleteSimple();
    completeSimple = loaded.client;
    codingAgentPackage = loaded.codingAgentPackage;
  }

  const model = resolveClassifierModel(ctx, config);
  if (!model) {
    throw new Error("No active model is available for auto approval.");
  }

  const auth = await resolveRequestAuth(ctx, model);

  const attributionHeaders = await isProviderAttributionEnabled(ctx.cwd, codingAgentPackage)
    ? getProviderAttributionHeaders(model)
    : undefined;
  const headers = { ...attributionHeaders, ...auth.headers };
  if (Object.keys(headers).length > 0) {
    auth.headers = headers;
  }

  const context = {
    systemPrompt: buildSystemPrompt(config),
    messages: [{
      role: "user",
      content: buildProjectedContext(ctx, subject),
      timestamp: Date.now(),
    }],
  };
  const timeoutMs = config.classifierTimeoutSeconds * 1000;

  const invoke = async (includeTemperature: boolean): Promise<string> => {
    const requestOptions: Record<string, unknown> = includeTemperature
      ? { temperature: 0, ...auth }
      : { ...auth };
    const response = await withTimeout(
      completeSimple(model, context, requestOptions),
      timeoutMs,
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
    return responseText;
  };

  // Some models, including openai-codex, do not support the temperature parameter. If the classifier fails with a temperature error, retry without it and mark the model as unsupported for future calls.
  const useTemperature = supportsTemperature(model);
  let responseText: string;
  try {
    responseText = await invoke(useTemperature);
  } catch (error) {
    if (!useTemperature || !isTemperatureError(error)) {
      throw error;
    }
    const key = getModelTemperatureKey(model);
    if (key) {
      temperatureUnsupportedModels.add(key);
    }
    responseText = await invoke(false);
  }
  return parseReviewDecision(responseText);
}
