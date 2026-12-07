import { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { buildModelListing, type NormalizedModel } from '../services/model-listing.js';
import { checkSpendCap, extractApiToken } from './proxy.js';
import { isModelAllowedForAuth, prependSystemPrompt, resolveAuth, type ResolvedAuth } from '../lib/system-prompt.js';
import { runInboundChat, type InboundChatWire } from '../lib/inbound-chat.js';
import {
  effortFromGeminiThinking,
  estimateGeminiTokens,
  geminiContentsToMessages,
  geminiFinishReason,
  geminiPartsFromResult,
  geminiResponseFormat,
  geminiResponseFromResult,
  geminiToolChoice,
  geminiToolsToChatTools,
  type GeminiInboundRequest,
} from '../lib/gemini-wire.js';
import { resolveGeminiModel } from '../services/gemini-map.js';

export const geminiRouter = Router();

const partSchema = z.object({}).passthrough();
const contentSchema = z.object({
  role: z.enum(['user', 'model']).optional(),
  parts: z.array(partSchema).optional(),
}).passthrough();
const generateSchema = z.object({
  contents: z.array(contentSchema).min(1),
  systemInstruction: z.object({ parts: z.array(partSchema).optional() }).passthrough().optional(),
  tools: z.array(z.object({}).passthrough()).optional(),
  toolConfig: z.object({}).passthrough().optional(),
  generationConfig: z.object({}).passthrough().optional(),
}).passthrough();

function sendError(res: Response, status: number, message: string, code = 'INVALID_ARGUMENT'): void {
  res.status(status).json({
    error: {
      code: status,
      message,
      status: code.toUpperCase(),
    },
  });
}

function authenticate(req: Request, res: Response): ResolvedAuth | null {
  const queryKey = typeof req.query.key === 'string' ? req.query.key.trim() : '';
  if (queryKey) {
    // Query credentials are a Gemini compatibility escape hatch and are
    // intentionally scoped to this router. Warn because URLs commonly land in
    // shell history, reverse-proxy logs, and referrer telemetry.
    console.warn('[Gemini] API key supplied in ?key=; prefer x-goog-api-key to avoid URL leakage');
  }
  const token = extractApiToken(req) ?? (queryKey || undefined);
  const auth = resolveAuth(token);
  if (!auth) {
    sendError(res, 401, 'Invalid API key', 'UNAUTHENTICATED');
    return null;
  }
  const cap = checkSpendCap(auth);
  if (!cap.ok) {
    if (cap.retryAfterSec !== undefined) {
      res.setHeader('Retry-After', String(cap.retryAfterSec));
    }
    sendError(res, cap.status, cap.message, cap.status === 429 ? 'RESOURCE_EXHAUSTED' : 'PERMISSION_DENIED');
    return null;
  }
  return auth;
}

function modelShape(model: NormalizedModel | null, autoContextWindow: number | null, id = 'auto') {
  const context = model?.contextWindow ?? autoContextWindow ?? 128_000;
  return {
    name: `models/${model?.id ?? id}`,
    displayName: model?.name ?? 'Auto (router picks the best available model)',
    description: model
      ? `Xlaunch Gateway catalog model served by ${model.ownedBy}`
      : 'Xlaunch Gateway automatically selects the best available model',
    inputTokenLimit: context,
    // The current catalog does not yet carry a separate output ceiling. Keep a
    // conservative interoperable value instead of inventing per-model limits.
    outputTokenLimit: Math.min(8192, context),
    supportedGenerationMethods: ['generateContent', 'streamGenerateContent', 'countTokens'],
    version: model?.id ?? id,
  };
}

geminiRouter.get('/models', (req, res) => {
  const auth = authenticate(req, res);
  if (!auth) return;
  const { models, autoContextWindow } = buildModelListing();
  const availableOnly = String(req.query.available ?? '').toLowerCase();
  const listed = ['1', 'true', 'yes'].includes(availableOnly)
    ? models.filter(model => model.available === 1)
    : models;
  const hasAllowlist = auth.kind === 'profile' && Boolean(auth.allowedModels && auth.allowedModels.length > 0);
  const filtered = hasAllowlist ? listed.filter(model => isModelAllowedForAuth(auth, model.id)) : listed;
  res.json({
    models: [
      ...(hasAllowlist ? [] : [modelShape(null, autoContextWindow)]),
      ...filtered.map(model => modelShape(model, autoContextWindow)),
    ],
  });
});

geminiRouter.get(/^\/models\/(.+)$/, (req, res) => {
  const auth = authenticate(req, res);
  if (!auth) return;
  const requested = decodeURIComponent(req.params[0]).replace(/^models\//, '');
  if (!isModelAllowedForAuth(auth, requested)) {
    sendError(res, 403, `Model '${requested}' is not permitted by this key's allowlist`, 'PERMISSION_DENIED');
    return;
  }
  const { models, autoContextWindow } = buildModelListing();
  if (requested === 'auto') {
    res.json(modelShape(null, autoContextWindow));
    return;
  }
  const model = models.find(entry => entry.id === requested);
  if (!model) {
    sendError(res, 404, `Model '${requested}' was not found`, 'NOT_FOUND');
    return;
  }
  res.json(modelShape(model, autoContextWindow));
});

function parseGenerateBody(req: Request, res: Response): GeminiInboundRequest | null {
  const parsed = generateSchema.safeParse(req.body);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .slice(0, 5)
      .map(error => `${error.path.join('.') || 'body'}: ${error.message}`)
      .join(', ');
    sendError(res, 400, `Invalid Gemini request: ${detail}`);
    return null;
  }
  return parsed.data as GeminiInboundRequest;
}

function actionModel(req: Request, suffix: string): string {
  const encoded = req.path.slice('/models/'.length, -suffix.length);
  return decodeURIComponent(encoded).replace(/^models\//, '');
}

function streamWire(altSse: boolean): InboundChatWire {
  let firstJsonChunk = true;
  const write = (res: Response, payload: Record<string, unknown>) => {
    const serialized = JSON.stringify(payload);
    if (altSse) {
      res.write(`data: ${serialized}\n\n`);
    } else {
      res.write(`${firstJsonChunk ? '' : ','}\n${serialized}`);
      firstJsonChunk = false;
    }
  };
  return {
    sendError,
    sendNonStream: (res, result) => res.json(geminiResponseFromResult(result)),
    startStream: (res) => {
      res.setHeader('Content-Type', altSse ? 'text/event-stream' : 'application/json');
      res.setHeader('Cache-Control', 'no-cache');
      if (!altSse) res.write('[');
    },
    sendTextDelta: (res, _route, text) => write(res, {
      candidates: [{ content: { role: 'model', parts: [{ text }] }, index: 0 }],
    }),
    sendReasoningDelta: (res, _route, text) => write(res, {
      candidates: [{ content: { role: 'model', parts: [{ text, thought: true }] }, index: 0 }],
    }),
    sendToolCalls: (res, _route, calls) => write(res, {
      candidates: [{
        content: {
          role: 'model',
          parts: geminiPartsFromResult({ text: '', reasoning: '', toolCalls: calls }),
        },
        index: 0,
      }],
    }),
    finishStream: (res, result) => {
      write(res, {
        candidates: [{
          content: { role: 'model', parts: [] },
          finishReason: geminiFinishReason(result.finishReason, result.toolCalls.length > 0),
          index: 0,
        }],
        usageMetadata: {
          promptTokenCount: result.promptTokens,
          candidatesTokenCount: result.completionTokens,
          totalTokenCount: result.promptTokens + result.completionTokens,
        },
        modelVersion: result.route.modelId,
      });
      if (!altSse) res.write('\n]');
      res.end();
    },
    sendStreamError: (res, message) => {
      write(res, { error: { code: 502, message, status: 'UNAVAILABLE' } });
      if (!altSse) res.write('\n]');
    },
  };
}

async function handleGenerate(req: Request, res: Response, stream: boolean): Promise<void> {
  const auth = authenticate(req, res);
  if (!auth) return;
  const body = parseGenerateBody(req, res);
  if (!body) return;
  const generation = body.generationConfig;
  const model = actionModel(
    req,
    stream ? ':streamGenerateContent' : ':generateContent',
  );
  const resolvedModel = resolveGeminiModel(model);
  if (!isModelAllowedForAuth(auth, model) && !isModelAllowedForAuth(auth, resolvedModel)) {
    const keyName = auth.kind === 'profile' ? auth.name : 'key';
    sendError(res, 403, `Model "${model}" is not permitted by key "${keyName}" allowlist.`, 'PERMISSION_DENIED');
    return;
  }
  const rawSession = req.headers['x-goog-request-id'] ?? req.headers['x-session-id'];
  const sessionId = Array.isArray(rawSession) ? rawSession[0] : rawSession;
  const tools = geminiToolsToChatTools(body.tools);
  await runInboundChat(req, res, {
    model: resolvedModel,
    messages: prependSystemPrompt(geminiContentsToMessages(body), auth.systemPrompt),
    stream,
    // Gemini CLI never sends maxOutputTokens; the shared 1024-token default
    // would truncate every response, so match Gemini's own model default.
    maxTokens: generation?.maxOutputTokens ?? 8192,
    temperature: generation?.temperature,
    topP: generation?.topP,
    topK: generation?.topK,
    stop: generation?.stopSequences,
    tools,
    // tool_choice without tools 400s on strict OpenAI-compatible upstreams.
    toolChoice: tools ? geminiToolChoice(body.toolConfig) : undefined,
    responseFormat: geminiResponseFormat(generation),
    reasoningEffort: effortFromGeminiThinking(generation),
    sessionId,
    endpoint: stream ? 'gemini/streamGenerateContent' : 'gemini/generateContent',
  }, streamWire(String(req.query.alt ?? '').toLowerCase() === 'sse'));
}

geminiRouter.post(/^\/models\/(.+):generateContent$/, (req, res) => {
  void handleGenerate(req, res, false);
});

geminiRouter.post(/^\/models\/(.+):streamGenerateContent$/, (req, res) => {
  void handleGenerate(req, res, true);
});

geminiRouter.post(/^\/models\/(.+):countTokens$/, (req, res) => {
  if (!authenticate(req, res)) return;
  const body = parseGenerateBody(req, res);
  if (!body) return;
  res.json({ totalTokens: estimateGeminiTokens(body) });
});
