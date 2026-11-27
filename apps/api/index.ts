import express from "express";
import cors from "cors";
import OpenAI from "openai";
import type { Request, Response } from "express";
import { requireAuth } from "./auth.js";

const OPENCODE_API_KEY = process.env.OPENCODE_API_KEY;
// Go and pay-as-you-go use different base URLs. Go is the default for
// AppForge; set OPENCODE_BASE_URL=https://opencode.ai/inference/openai/v1
// to switch back to pay-as-you-go credits.
const OPENCODE_BASE_URL =
  process.env.OPENCODE_BASE_URL ||
  "https://opencode.ai/inference/go/openai/v1";

/**
 * OpenCode Console model chain. The first model that produces a token wins;
 * failures before the first token fall through to the next model. These are
 * intentionally different model families so one provider outage cannot take
 * the whole builder down.
 */
const CHAT_MODELS = Array.from(
  new Set(
    [
      process.env.OPENCODE_PRIMARY_MODEL || "deepseek-v4.1-flash",
      process.env.OPENCODE_FALLBACK_MODEL_1 || "glm-5.3-flash",
      process.env.OPENCODE_FALLBACK_MODEL_2 || "claude-haiku-5-5",
    ]
      .map((model) => model.trim())
      .filter(Boolean)
  )
);
const CLASSIFIER_MODEL = process.env.OPENCODE_CLASSIFIER_MODEL || "deepseek-v4.1-flash";
const MAX_OUTPUT_TOKENS = 16_000;
const TTFT_TIMEOUT_MS = Number(process.env.OPENCODE_TTFT_TIMEOUT_MS) || 15_000;

const MAX_PROMPT_LENGTH = 4000;
const MAX_CONTEXT_LENGTH = 250_000;
const MAX_USER_CHANGES_LENGTH = 100_000;
const RATE_LIMIT = { windowMs: 60_000, max: 20 };
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

/**
 * DeepSeek V4 defaults to high-effort thinking. A low effort keeps the first
 * token fast while still giving the model room to plan. Override with
 * LLM_REASONING_EFFORT=none|minimal|low|medium|high|xhigh|max.
 */
type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
const REASONING_EFFORTS: ReasoningEffort[] = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];
const requestedEffort = process.env.LLM_REASONING_EFFORT as ReasoningEffort | undefined;
const REASONING_EFFORT: ReasoningEffort =
  requestedEffort && REASONING_EFFORTS.includes(requestedEffort) ? requestedEffort : "low";

type ChatMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

type ChatUsage = {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cost?: number;
  opencode?: {
    allowance?: number;
    tokens?: {
      reasoning?: number;
      cache_read?: number;
      cache_write_5m?: number;
      cache_write_1h?: number;
    };
  };
};

function clientKey(req: Request): string {
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf) return cf;
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded) return forwarded.split(',')[0].trim();
  return req.ip || 'unknown';
}

function isRateLimited(req: Request): boolean {
  if (rateBuckets.size > 10_000) {
    const now = Date.now();
    for (const [key, bucket] of rateBuckets) {
      if (bucket.resetAt <= now) rateBuckets.delete(key);
    }
  }
  const key = clientKey(req);
  const now = Date.now();
  const bucket = rateBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    rateBuckets.set(key, { count: 1, resetAt: now + RATE_LIMIT.windowMs });
    return false;
  }
  bucket.count += 1;
  return bucket.count > RATE_LIMIT.max;
}

const USER_RATE_LIMIT = { windowMs: 60_000, max: 15 };
const userRateBuckets = new Map<string, { count: number; resetAt: number }>();

function isUserRateLimited(res: Response): boolean {
  const userId = res.locals.userId as string | undefined;
  if (!userId) return true;
  if (userRateBuckets.size > 10_000) {
    const now = Date.now();
    for (const [key, bucket] of userRateBuckets) {
      if (bucket.resetAt <= now) userRateBuckets.delete(key);
    }
  }
  const now = Date.now();
  const bucket = userRateBuckets.get(userId);
  if (!bucket || bucket.resetAt <= now) {
    userRateBuckets.set(userId, { count: 1, resetAt: now + USER_RATE_LIMIT.windowMs });
    return false;
  }
  bucket.count += 1;
  return bucket.count > USER_RATE_LIMIT.max;
}

import { getSystemPrompt } from './prompts/systemPrompt.ts';
import { templatePrompt } from "./prompts/templatePrompt.ts";
import { reactFileTree } from "./template/react.ts";
import { uiPrompt } from "./prompts/uiPrompt.ts";
import { nodeFileTree } from "./template/node.ts";

const opencode = OPENCODE_API_KEY
  ? new OpenAI({
      apiKey: OPENCODE_API_KEY,
      baseURL: OPENCODE_BASE_URL,
      defaultHeaders: {
        // Go asks clients to identify themselves and send a stable session
        // header. The per-request session header is set in streamChatModel.
        "User-Agent": "AppForge/1.0",
      },
    })
  : null;

interface AbortRef {
  current: AbortController | null;
}

async function streamChatModel(opts: {
  model: string;
  messages: ChatMessage[];
  res: Response;
  sessionId?: string;
  signal: AbortSignal;
  onFirstToken: () => void;
}): Promise<{ model: string; wroteContent: boolean; chars: number; usage?: ChatUsage }> {
  if (!opencode) {
    throw new Error("OPENCODE_API_KEY is not configured");
  }

  const stream = await opencode.chat.completions.create(
    {
      model: opts.model,
      messages: opts.messages,
      max_tokens: MAX_OUTPUT_TOKENS,
      stream: true,
      stream_options: { include_usage: true },
      reasoning_effort: REASONING_EFFORT,
      ...(opts.sessionId ? { user: opts.sessionId } : {}),
    },
    {
      signal: opts.signal,
      headers: {
        "x-opencode-session": opts.sessionId || "appforge-default",
      },
    }
  );

  let wroteContent = false;
  let chars = 0;
  let usage: ChatUsage | undefined;

  for await (const chunk of stream) {
    if (opts.signal.aborted || opts.res.writableEnded) break;

    const delta = chunk.choices?.[0]?.delta?.content;
    if (delta) {
      if (!wroteContent) {
        wroteContent = true;
        opts.onFirstToken();
      }
      chars += delta.length;
      opts.res.write(delta);
    }

    if (chunk.usage) {
      usage = chunk.usage as unknown as ChatUsage;
    }
  }

  return { model: opts.model, wroteContent, chars, usage };
}

async function streamChatWithFallback(opts: {
  messages: ChatMessage[];
  res: Response;
  sessionId?: string;
  abortRef: AbortRef;
  clientGone: () => boolean;
}): Promise<{ model: string; chars: number; usage?: ChatUsage; ttft?: number }> {
  let lastError: unknown;

  for (const model of CHAT_MODELS) {
    if (opts.clientGone() || opts.res.writableEnded) {
      break;
    }

    const controller = new AbortController();
    opts.abortRef.current = controller;

    let wroteContent = false;
    let firstTokenAt = 0;
    const startedAt = Date.now();
    const timeout = setTimeout(() => {
      if (!wroteContent) {
        controller.abort(
          new Error(`No token from ${model} within ${TTFT_TIMEOUT_MS}ms`)
        );
      }
    }, TTFT_TIMEOUT_MS);

    try {
      const result = await streamChatModel({
        model,
        messages: opts.messages,
        res: opts.res,
        sessionId: opts.sessionId,
        signal: controller.signal,
        onFirstToken: () => {
          if (wroteContent) return;
          wroteContent = true;
          firstTokenAt = Date.now();
          clearTimeout(timeout);
          console.log(
            `[chat] model=${model} first token after ${firstTokenAt - startedAt}ms`
          );
        },
      });

      clearTimeout(timeout);

      if (result.wroteContent) {
        return {
          model,
          chars: result.chars,
          usage: result.usage,
          ttft: firstTokenAt ? firstTokenAt - startedAt : undefined,
        };
      }

      lastError = new Error(`${model} returned no content`);
      console.warn(`[chat] model=${model} returned no content; trying next model`);
    } catch (error) {
      clearTimeout(timeout);

      if (opts.clientGone() || opts.res.writableEnded) {
        return { model, chars: 0 };
      }

      // Once text has been sent, switching models would interleave two
      // responses. Surface the failure and let the client show the sentinel.
      if (wroteContent) {
        throw error;
      }

      // A missing/invalid key or an empty balance affects every model in the
      // chain; retrying the other two would only waste requests.
      const status = (error as { status?: number })?.status;
      if (status === 401 || status === 402) {
        throw error;
      }

      lastError = error;
      console.warn(
        `[chat] model=${model} failed before first token:`,
        error instanceof Error ? error.message : error
      );
    } finally {
      if (opts.abortRef.current === controller) {
        opts.abortRef.current = null;
      }
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error("All model attempts failed before producing a token");
}

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '2mb' }));
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

app.get("/", (_req, res) => {
  res.json({ status: "ok" });
});

import { projectsRouter } from './projects.ts';
app.use('/projects', projectsRouter);

app.use((req, res, next) => {
  const bodySize = req.body != null ? JSON.stringify(req.body).length : 0;
  console.log(`${req.method} ${req.path} bodyBytes=${bodySize}`);
  next();
});


app.post("/template", requireAuth, async (req, res) => {

  if (isUserRateLimited(res) || isRateLimited(req)) {
    res.status(429).json({ error: "Too many requests. Please try again shortly." });
    return;
  }

  try {
    
    const { prompt } = req.body;

    if (typeof prompt !== "string" || prompt.trim().length === 0) {
      res.status(400).json({
        error: "Prompt needs to be passed properly as value to the prompt field in JSON"
      });
      return;
    }

    if (prompt.length > MAX_PROMPT_LENGTH) {
      res.status(400).json({ error: `Prompt exceeds ${MAX_PROMPT_LENGTH} characters` });
      return;
    }

    const classification = await classifyTemplate(prompt);

    const templatePrompts = getTemplatePrompts(classification);

    if (!Object.values(PromptTemplate).includes(classification as PromptTemplate)) {
      res.status(400).json({ 
        error: "Could not classify request. Only Node.js and React apps are supported."
      });
      return;
    }

    res.json({
      classification,
      userPrompt: prompt,
      templateLength: templatePrompts.length,
      prompts: templatePrompts  // Full prompts for chat endpoint
    });

  } catch (error) {
    console.error("Template endpoint error:", error);
    res.status(500).json({ error: "Failed to generate template" });
  }

})

app.post('/chat', requireAuth, async(req, res) => {

  if (isUserRateLimited(res) || isRateLimited(req)) {
    res.status(429).json({ error: "Too many requests. Please try again shortly." });
    return;
  }

  try {

    const { userPrompt, prompts, context, userChanges } = req.body;

    if (typeof userPrompt !== "string" || userPrompt.trim().length === 0) {
      res.status(400).json({ error: "Prompt required" });
      return;
    }

    if (userPrompt.length > MAX_PROMPT_LENGTH) {
      res.status(400).json({ error: `Prompt exceeds ${MAX_PROMPT_LENGTH} characters` });
      return;
    }

    if ((!Array.isArray(prompts) || prompts.length === 0) && !context) {
      res.status(400).json({ error: "templates array or project context required" });
      return;
    }

    if (context !== undefined && (typeof context !== "string" || context.length > MAX_CONTEXT_LENGTH)) {
      res.status(400).json({ error: `Project context exceeds ${MAX_CONTEXT_LENGTH} characters` });
      return;
    }

    if (userChanges !== undefined && (typeof userChanges !== "string" || userChanges.length > MAX_USER_CHANGES_LENGTH)) {
      res.status(400).json({ error: `User modifications exceed ${MAX_USER_CHANGES_LENGTH} characters` });
      return;
    }

    const GENERATION_INSTRUCTIONS = `<generation_instructions>
The starter project files described in the previous messages ALREADY EXIST on disk and are running on the dev server.
- Emit <boltAction type="file"> actions ONLY for files you CREATE or MODIFY in this response.
- Do not re-emit unchanged starter files.
- When modifying a file, include its COMPLETE, updated content.
- Keep the response as short as possible while fully solving the request.
</generation_instructions>`;

    const messages: { role: 'system' | 'user' | 'assistant'; content: string }[] = [
      { role: 'system', content: getSystemPrompt() },
      ...(Array.isArray(prompts) ? prompts.map((p: string) => ({ role: 'system' as const, content: p })) : []),
      ...(context ? [{ role: 'system' as const, content: context }] : []),
      { role: 'system', content: GENERATION_INSTRUCTIONS },
      { role: 'user', content: userChanges ? `${userChanges}\n\n${userPrompt}` : userPrompt }
    ];

    const sessionId =
      typeof req.body?.sessionId === 'string' && req.body.sessionId.trim()
        ? req.body.sessionId.trim().slice(0, 256)
        : undefined;

    if (!opencode) {
      res.status(500).json({ error: "OPENCODE_API_KEY is not configured" });
      return;
    }

    const startedAt = Date.now();
    const abortRef: AbortRef = { current: null };
    let clientGone = false;
    let onClose: (() => void) | null = null;

    // The payload is raw artifact text, not SSE frames. text/plain is the
    // honest type; the streaming headers below keep proxies from buffering it.
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    // Flush headers and a harmless newline immediately so the browser starts
    // reading right away instead of waiting for the model's first token.
    res.flushHeaders();
    res.write('\n');

    onClose = () => {
      if (!res.writableEnded) {
        clientGone = true;
        abortRef.current?.abort();
      }
    };
    res.on('close', onClose);

    const result = await streamChatWithFallback({
      messages,
      res,
      sessionId,
      abortRef,
      clientGone: () => clientGone,
    });

    if (!clientGone && !res.writableEnded) {
      res.end();
    }

    const elapsed = Date.now() - startedAt;
    console.log(
      `[chat] model=${result.model} stream finished: ${result.chars} chars in ${elapsed}ms` +
        (result.ttft ? ` (ttft ${result.ttft}ms)` : '')
    );

    if (result.usage) {
      const usage = result.usage;
      console.log(
        `[chat] usage model=${result.model} input=${usage.prompt_tokens ?? '?'} output=${usage.completion_tokens ?? '?'} cost=${usage.cost ?? '?'}` +
          ` allowance=${usage.opencode?.allowance ?? '?'}` +
          ` reasoning=${usage.opencode?.tokens?.reasoning ?? 0} cache_read=${usage.opencode?.tokens?.cache_read ?? 0}`
      );
    }

  } catch (error) {
      console.error("Chat endpoint error:", error);
      if (!res.writableEnded) {
        if (res.headersSent) {
          res.write("\n\n[appforge-stream-error]\n");
          res.end();
        } else {
          res.status(500).json({ error: "Failed to generate response" });
        }
      }
  }

})

const port = Number(process.env.PORT) || 3000;

app.listen(port, () => {
  console.log(`Server running on localhost:${port}`);
});

enum PromptTemplate {
  NODE = 'Node',
  REACT = 'React',
  OTHER = 'Other'
}

const NODE_SIGNAL =
  /\b(node(?:\.?js)?|express|backend|back-end|api|server|rest(?:ful)?\s+api|api\s+server|cli|command[- ]line|server[- ]side|microservice|database|websocket|socket\.io|prisma|postgres|sql)\b/i;
const REACT_SIGNAL =
  /\b(react|next(?:\.?js)?|vite|frontend|front-end|ui|website|web\s+app|dashboard|tailwind|landing\s+page|component|spa|single[- ]page|design|theme|button|beautiful|clean|style|styling|css|layout|page)\b/i;

function classifyTemplateHeuristic(prompt: string): PromptTemplate {
  const text = prompt.toLowerCase();
  // Prefer the frontend template when both worlds are mentioned: it is the
  // one that can render a usable result in the preview.
  if (REACT_SIGNAL.test(text)) return PromptTemplate.REACT;
  if (NODE_SIGNAL.test(text)) return PromptTemplate.NODE;
  return PromptTemplate.REACT;
}

async function classifyTemplate(prompt: string): Promise<PromptTemplate> {
  // A one-word decision does not justify an LLM round-trip on the critical
  // path, especially with a reasoning model. Keep the LLM path available for
  // ambiguous cases via LLM_CLASSIFIER=true, but default to the cheap,
  // deterministic classifier.
  if (process.env.LLM_CLASSIFIER !== 'true') {
    return classifyTemplateHeuristic(prompt);
  }

  try {
    if (!opencode) {
      console.error('OPENCODE_API_KEY is not configured; using heuristic classifier');
      return PromptTemplate.OTHER;
    }

    const template_result = await opencode.chat.completions.create({
      model: CLASSIFIER_MODEL,
      messages: [
        {
          role: 'system',
          content: templatePrompt,
        },
        {
          role: 'user',
          content: prompt,
        },
      ],
      max_tokens: 128,
      reasoning_effort: REASONING_EFFORT,
    }, {
      headers: { "x-opencode-session": "appforge-classifier" },
    });

  const template_text = template_result.choices?.[0]?.message?.content ?? '';
  console.log('Raw template response: ', template_text);

  if (!template_text || template_text.trim() === '') {
    console.error('Empty response from LLM - likely rate limited or model unavailable');
    return PromptTemplate.OTHER;
  }

  const classification = template_text.trim().toLowerCase();
  console.log('Normalized classification: ', classification);

  if (classification.includes('node')) {
    return PromptTemplate.NODE;
  } else if (classification.includes('react')) {
    return PromptTemplate.REACT;
  } else {
    console.log('Classification failed, returning OTHER');
    return PromptTemplate.OTHER;
  }
  } catch (error) {
    console.error("Classification error:", error);
    return PromptTemplate.OTHER;
  }
}

function getTemplatePrompts(classification: PromptTemplate): string[] {
  console.log(classification);
  switch (classification) {
    case PromptTemplate.NODE:
      return [nodeFileTree];
    case PromptTemplate.REACT:
      return [uiPrompt, reactFileTree];
    case PromptTemplate.OTHER:
    default:
      return [];
  }
}