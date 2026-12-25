import type { FastifyInstance } from 'fastify';
import OpenAI from 'openai';
import { z } from 'zod';
import { env } from '../../config/env';
import { pool } from '../../db/pool';
import { AppError } from '../../utils/errors';
import { classify_delay, get_order, get_order_events } from './support.tools';

const askSchema = z.object({ order_id: z.uuid(), question: z.string().trim().min(1).max(4000) });
const toolArgsSchema = z.object({ order_id: z.uuid() });
const toolNames = ['get_order', 'get_order_events', 'classify_delay'] as const;
type ToolName = typeof toolNames[number];
const toolDefinitions: OpenAI.Chat.Completions.ChatCompletionTool[] = toolNames.map((name) => ({
  type: 'function',
  function: {
    name,
    description: name === 'get_order' ? 'Read the order record, assigned rider information, and computed ETA.'
      : name === 'get_order_events' ? 'Read chronological events for an order.'
        : 'Classify an order delay from persisted order timestamps, offers, and events.',
    parameters: { type: 'object', properties: { order_id: { type: 'string', format: 'uuid' } }, required: ['order_id'], additionalProperties: false },
  },
}));

async function executeTool(name: ToolName, orderId: string): Promise<unknown> {
  if (name === 'get_order') return get_order(orderId);
  if (name === 'get_order_events') return get_order_events(orderId);
  return classify_delay(orderId);
}

function groundedAnswer(order: Awaited<ReturnType<typeof get_order>>, delay: Awaited<ReturnType<typeof classify_delay>>): string {
  return `Order status: ${order.order.status}. Estimated time: ${order.eta_seconds} seconds. Delay reason: ${delay.delay_reason} (${delay.severity}). ${delay.explanation}`;
}

export async function supportRoutes(app: FastifyInstance): Promise<void> {
  app.post('/ask', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } }, preHandler: [app.authenticate, app.requireRole('customer', 'restaurant', 'rider', 'admin')], schema: {
    tags: ['support'], summary: 'Ask a grounded question about an order', security: [{ bearerAuth: [] }],
    body: { type: 'object', required: ['order_id', 'question'], properties: { order_id: { type: 'string', format: 'uuid' }, question: { type: 'string', minLength: 1, maxLength: 4000 } } },
  } }, async (request) => {
    const body = askSchema.parse(request.body);
    const order = await get_order(body.order_id);
    const user = request.user;
    if (user.role !== 'admin' && user.sub !== order.order.customer_id && user.sub !== order.order.restaurant_id && user.sub !== order.order.assigned_rider_id) {
      throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
    }
    const events = await get_order_events(body.order_id);
    const delay = await classify_delay(body.order_id);
    const toolCallsUsed: string[] = [...toolNames];
    const llmToolsUsed: ToolName[] = [];
    let answer: string;
    let mode: 'tool_fallback' | 'llm_tool_calling' = 'tool_fallback';

    if (env.OPENAI_API_KEY) {
      try {
        const openai = new OpenAI({ apiKey: env.OPENAI_API_KEY });
        const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
          { role: 'system', content: `Current timestamp: ${new Date().toISOString()}. Answer strictly from tool outputs. Never invent statuses, ETAs, timestamps, or events. Cite the exact status and delay_reason.` },
          { role: 'user', content: `Question: ${body.question}\nOrder ID: ${body.order_id}` },
        ];
        let llmAnswer: string | undefined;
        for (let round = 0; round < 3; round++) {
          const completion = await openai.chat.completions.create({
            model: env.OPENAI_MODEL,
            messages,
            tools: toolDefinitions,
            tool_choice: round === 0 ? 'required' : 'auto',
          });
          const message = completion.choices[0]?.message;
          if (!message) break;
          messages.push(message);
          if (!message.tool_calls?.length) {
            llmAnswer = message.content ?? undefined;
            break;
          }
          for (const toolCall of message.tool_calls) {
            if (toolCall.type !== 'function' || !toolNames.includes(toolCall.function.name as ToolName)) {
              throw new Error('Model requested an unsupported tool');
            }
            const name = toolCall.function.name as ToolName;
            const args = toolArgsSchema.parse(JSON.parse(toolCall.function.arguments));
            if (args.order_id !== body.order_id) throw new Error('Model requested a different order');
            llmToolsUsed.push(name);
            toolCallsUsed.push(name);
            const output = await executeTool(name, args.order_id);
            messages.push({ role: 'tool', tool_call_id: toolCall.id, content: JSON.stringify(output) });
          }
        }
        const statusTokens = llmAnswer?.match(/\b(PLACED|ACCEPTED|READY|PICKED_UP|DELIVERED|CANCELLED)\b/g) ?? [];
        const containsMismatchedStatus = statusTokens.some((status) => status !== order.order.status);
        if (llmToolsUsed.length > 0 && llmAnswer && !containsMismatchedStatus
          && llmAnswer.includes(order.order.status) && llmAnswer.includes(delay.delay_reason)) {
          answer = llmAnswer;
          mode = 'llm_tool_calling';
        } else answer = groundedAnswer(order, delay);
      } catch {
        answer = groundedAnswer(order, delay);
        mode = 'tool_fallback';
      }
    } else answer = groundedAnswer(order, delay);

    return {
      order_id: body.order_id,
      status: order.order.status,
      eta_seconds: order.eta_seconds,
      delay_reason: delay.delay_reason,
      severity: delay.severity,
      answer,
      tool_calls_used: [...new Set(mode === 'llm_tool_calling' ? llmToolsUsed : toolCallsUsed)],
      mode,
    };
  });
}
