import express from "express";
import cors from "cors";
import type { Request, Response } from "express";
import { requireAuth } from "./auth.js";

const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const models: string[] = ['deepseek/deepseek-v4-flash-0731', 'deepseek/deepseek-v3.2'];

const MAX_PROMPT_LENGTH = 4000;
const MAX_CONTEXT_LENGTH = 250_000;
const MAX_USER_CHANGES_LENGTH = 100_000;
const RATE_LIMIT = { windowMs: 60_000, max: 20 };
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

/**
 * DeepSeek V4 defaults to high-effort thinking. That is great for hard
 * problems, but it burns seconds before the first visible token, which is
 * exactly the wrong trade-off for a code-generation UI. "none" disables
 * thinking; override with LLM_REASONING_EFFORT=low|medium|high if needed.
 */
type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
const REASONING_EFFORTS: ReasoningEffort[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const requestedEffort = process.env.LLM_REASONING_EFFORT as ReasoningEffort | undefined;
const REASONING_EFFORT: ReasoningEffort =
  requestedEffort && REASONING_EFFORTS.includes(requestedEffort) ? requestedEffort : 'none';
const MODEL_ROUTING =
  process.env.LLM_PROVIDER_SORT === 'off' ? undefined : { sort: 'throughput' as const };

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

import { OpenRouter } from '@openrouter/sdk';
import { getSystemPrompt } from './prompts/systemPrompt.ts';
import { templatePrompt } from "./prompts/templatePrompt.ts";
import { reactFileTree } from "./template/react.ts";
import { uiPrompt } from "./prompts/uiPrompt.ts";
import { nodeFileTree } from "./template/node.ts";

const openRouter = new OpenRouter({
  apiKey: OPENROUTER_API_KEY,
});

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

    const startedAt = Date.now();
    const result = await openRouter.callModel({
      models: models,
  
      input: messages,

      maxOutputTokens: 16000,

      // Do not spend seconds "thinking" before the first file is emitted.
      reasoning: { effort: REASONING_EFFORT },
      // Same model, but let OpenRouter pick the fastest healthy provider.
      provider: MODEL_ROUTING,
      // Sticky routing keeps follow-up prompts on a warm provider/cache.
      ...(sessionId ? { sessionId } : {})

    });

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

    let streamedChars = 0;
    let firstDeltaAt = 0;
    for await (const delta of result.getTextStream()) {
      if (res.writableEnded) break;
      if (!firstDeltaAt) {
        firstDeltaAt = Date.now();
        console.log(`[chat] first token after ${firstDeltaAt - startedAt}ms`);
      }
      streamedChars += delta.length;
      res.write(delta);
    }

    res.end();
    console.log(
      `[chat] stream finished: ${streamedChars} chars in ${Date.now() - startedAt}ms` +
        (firstDeltaAt ? ` (ttft ${firstDeltaAt - startedAt}ms)` : '')
    );

    try {
      const response = await result.getResponse();
      const usage = response?.usage;
      if (usage) {
        console.log(`[chat] usage input=${usage.inputTokens} output=${usage.outputTokens} cached=${usage.inputTokensDetails?.cachedTokens ?? 0}`);
      }
    } catch (usageError) {
      console.warn('[chat] failed to read usage', usageError);
    }

  } catch (error) {
      console.error("Chat endpoint error:", error);
      if (res.headersSent) {
        res.write("\n\n[appforge-stream-error]\n");
        res.end();
        return;
      }
      res.status(500).json({ error: "Failed to generate response" });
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
    const template_result = await openRouter.callModel({
    models: models,
    input: [
      {
        role: 'system',
        content: templatePrompt,
      },
      {
        role: 'user',
        content: prompt,
      }
    ],
    maxOutputTokens: 16,
    reasoning: { effort: 'none' },
    provider: MODEL_ROUTING,
  });

  const template_text = await template_result.getText();
  console.log('Raw template repsonse: ', template_text);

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