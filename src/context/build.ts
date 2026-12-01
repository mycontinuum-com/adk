import type {
  RenderContext,
  Agent,
  ModelStartEvent,
  ModelEndEvent,
  ModelUsage,
  ContextMessageSummary,
  ContextToolSummary,
  Event,
  FunctionTool,
  OutputMode,
} from '../types'
import type { Session } from '../types'
import type { LiveAgent } from '../types/runnables'
import type { StateSchema } from '../types/schema'
import type { AnyZodSchema } from '../types/zod'

import { failedWithoutSpending } from '../core/retry'
import { partitionTools, expandMCPTools, signalOutput, isOutputSignal } from '../core/tools'
import { estimateTokens } from '../core/usage-log'
import { providerErrorCode } from '../errors/types'
import { getInnerModel } from '../providers/models'
import { zodToToolSchema } from '../providers/zodToJsonSchema'
import { createEventId } from '../session'
import { isSupportedZodSchema, schemaKind } from '../types/zod'
import { createStateAccessor } from './state'

function isObjectSchema(schema: unknown): boolean {
  return isSupportedZodSchema(schema) && schemaKind(schema) === 'object'
}

interface OutputAnalysis {
  schema?: AnyZodSchema
  mode?: OutputMode
  outputTool?: FunctionTool
}

function analyzeOutput(agent: Agent): OutputAnalysis {
  const output = agent.output
  if (!output || typeof output === 'string') return {}
  if ('name' in output && 'description' in output) {
    return { outputTool: output as FunctionTool }
  }
  if ('schema' in output && isObjectSchema(output.schema)) {
    return { schema: output.schema, mode: output.mode ?? 'native' }
  }
  return {}
}

export function eventToMessageSummary(event: Event): ContextMessageSummary | null {
  switch (event.type) {
    case 'system':
      return { role: 'system', content: event.text }
    case 'user':
      return { role: 'user', content: event.text }
    case 'assistant':
      return { role: 'assistant', content: event.text }
    case 'thought':
      return { role: 'thought', content: event.text }
    case 'tool_call':
      return {
        role: 'tool_call',
        content: `${event.name} ${JSON.stringify(event.args)}`,
      }
    case 'tool_result':
      return {
        role: 'tool_result',
        content: event.error
          ? `${event.name} error: ${event.error}`
          : `${event.name} ${JSON.stringify(event.result)}`,
      }
    default:
      return null
  }
}

function toolToSummary(tool: FunctionTool): ContextToolSummary {
  return {
    name: tool.name,
    description: tool.description,
  }
}

function getOutputSchemaName(ctx: RenderContext): string | undefined {
  const output = ctx.agent.output
  if (!output) return undefined
  if (typeof output === 'string') return output
  if ('key' in output) return output.key
  return `${ctx.agent.name}.output`
}

/**
 * What a model call cut off before it reported usage spent: the input estimated when it started,
 * and no output. `undefined` when it started without an estimate.
 */
export function cutOffUsage(
  start: Pick<ModelStartEvent, 'estimatedInput'> | undefined,
  serviceTier?: string,
): ModelUsage | undefined {
  const input = start?.estimatedInput
  return (
    input && { ...input, outputTokens: 0, estimated: true, ...(serviceTier && { serviceTier }) }
  )
}

export function createStartEvent(
  ctx: RenderContext,
  stepIndex: number,
  invocationId: string,
): ModelStartEvent {
  return {
    id: createEventId(),
    type: 'model_start',
    createdAt: Date.now(),
    invocationId,
    agentName: ctx.agentName,
    stepIndex,
    messageCount: ctx.events.filter((event) => eventToMessageSummary(event)).length,
    tools: ctx.functionTools.map(toolToSummary),
    outputSchema: ctx.outputSchema ? getOutputSchemaName(ctx) : undefined,
    estimatedInput: estimatedInputOf(ctx),
  }
}

/** The model a request goes to and its input, estimated from the characters it sends. */
function estimatedInputOf(ctx: RenderContext): NonNullable<ModelStartEvent['estimatedInput']> {
  let characters = 0
  for (const event of ctx.events) {
    characters += eventToMessageSummary(event)?.content.length ?? 0
  }
  for (const tool of ctx.functionTools) {
    characters += JSON.stringify(zodToToolSchema(tool.name, tool.description, tool.schema)).length
  }
  if (ctx.outputSchema && ctx.outputMode === 'native') {
    characters += JSON.stringify(
      zodToToolSchema(getOutputSchemaName(ctx) ?? 'output', '', ctx.outputSchema),
    ).length
  }
  const model = ctx.agent.kind === 'agent' ? getInnerModel(ctx.agent.model) : ctx.agent.model
  return {
    provider: model.provider,
    modelName: model.name,
    inputTokens: estimateTokens(characters),
  }
}

/** A global symbol, so the adapter and core agree on it when published as separate bundles. */
const SENT_AT = Symbol.for('animahealth.adk.sentAtTier')

/**
 * Marks an error a request failed with as sent at `serviceTier`, so `spentByFailedAttempt` prices
 * it at that tier wherever the error is caught. Returns the error.
 */
export function sentAtTier<E>(error: E, serviceTier: string | undefined): E {
  if (serviceTier && typeof error === 'object' && error !== null) {
    Object.defineProperty(error, SENT_AT, { value: serviceTier, configurable: true })
  }
  return error
}

/**
 * What a failed model request spent: nothing when `failedWithoutSpending`, otherwise `cutOffUsage`
 * at the tier the request was sent at (`serviceTier`, else the tier `sentAtTier` marked the error
 * with), so a cut-off flex request is priced at flex rates.
 */
export function spentByFailedAttempt({
  error,
  start,
  serviceTier,
}: {
  error: unknown
  start: Pick<ModelStartEvent, 'estimatedInput'> | undefined
  serviceTier?: string
}): ModelUsage | undefined {
  if (!failedWithoutSpending(error)) {
    return cutOffUsage(start, serviceTier ?? sentTierOf(error))
  }
  const model = start?.estimatedInput
  const tier = serviceTier ?? sentTierOf(error)
  return {
    ...(model?.provider && { provider: model.provider }),
    ...(model?.modelName && { modelName: model.modelName }),
    ...(tier && { serviceTier: tier }),
    inputTokens: 0,
    outputTokens: 0,
  }
}

/** The tier `sentAtTier` marked `error` with. */
function sentTierOf(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null ? Reflect.get(error, SENT_AT) : undefined
}

/** The code that names why a request failed, never any of its message. */
function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = providerErrorCode('code' in error ? error.code : undefined)
  if (code) return code
  return 'status' in error && typeof error.status === 'number' ? `http_${error.status}` : undefined
}

/**
 * The `model_end` of a request an adapter abandoned to retry or fall back, which the runner records
 * as a model call of the step under way.
 */
export function abandonedAttemptEnd({
  ctx,
  error,
  durationMs,
  serviceTier,
}: {
  ctx: RenderContext
  error: unknown
  durationMs: number
  /** The tier the abandoned request was sent at, when not the standard one. */
  serviceTier?: string
}): ModelEndEvent {
  return createEndEvent({
    invocationId: ctx.invocationId,
    agentName: ctx.agentName,
    stepIndex: 0,
    durationMs,
    usage: spentByFailedAttempt({
      error,
      start: { estimatedInput: estimatedInputOf(ctx) },
      serviceTier,
    }),
    finishReason: 'error',
    error: error instanceof Error ? error.message : String(error),
    errorCode: errorCodeOf(error),
  })
}

export interface CreateEndEventOptions {
  invocationId: string
  agentName: string
  stepIndex: number
  durationMs: number
  usage?: ModelUsage
  finishReason?: ModelEndEvent['finishReason']
  error?: string
  errorCode?: string
}

export function createEndEvent(options: CreateEndEventOptions): ModelEndEvent {
  return {
    id: createEventId(),
    type: 'model_end',
    createdAt: Date.now(),
    invocationId: options.invocationId,
    agentName: options.agentName,
    stepIndex: options.stepIndex,
    durationMs: options.durationMs,
    usage: options.usage,
    finishReason: options.finishReason,
    error: options.error,
    ...(options.errorCode && { errorCode: options.errorCode }),
  }
}

/**
 * The function tools an agent offers the model, its output tool among them, as the tool loop must
 * run them: an output tool that is not also in `tools` is still offered, so it must still run.
 */
export function offeredFunctionTools(agent: Agent, functionTools: FunctionTool[]): FunctionTool[] {
  return withOutputTool(functionTools, analyzeOutput(agent).outputTool)
}

function withOutputTool(functionTools: FunctionTool[], outputTool?: FunctionTool): FunctionTool[] {
  if (!outputTool) return functionTools
  const wrapped = ensureOutputSignal(outputTool)
  const idx = functionTools.findIndex((t) => t.name === outputTool.name)
  if (idx >= 0) {
    const copy = [...functionTools]
    copy[idx] = wrapped
    return copy
  }
  return [...functionTools, wrapped]
}

/**
 * Wraps an output tool so its execute always produces an OutputSignal. If the user already calls
 * ctx.output(), the signal passes through unchanged. Otherwise, the tool's return value (or
 * ctx.args if undefined) is auto-wrapped.
 */
function ensureOutputSignal(tool: FunctionTool): FunctionTool {
  const originalExecute = tool.execute
  return {
    ...tool,
    execute: async (ctx: any) => {
      const result = originalExecute ? await originalExecute(ctx) : undefined
      if (isOutputSignal(result)) return result
      return signalOutput(result === undefined ? ctx.args : result)
    },
  }
}

export function createRenderContext(
  session: Session,
  agent: Agent,
  invocationId: string,
): RenderContext {
  const { schema, mode, outputTool } = analyzeOutput(agent)
  const { functionTools, providerTools } = partitionTools(agent.tools)
  return {
    invocationId,
    agentName: agent.name,
    session,
    state: createStateAccessor(session, invocationId),
    agent,
    events: [],
    functionTools: withOutputTool(functionTools as FunctionTool[], outputTool),
    providerTools,
    outputSchema: schema,
    outputMode: mode,
  }
}

async function createRenderContextAsync(
  session: Session,
  agent: Agent,
  invocationId: string,
): Promise<RenderContext> {
  const { schema, mode, outputTool } = analyzeOutput(agent)
  const { functionTools, providerTools } = await expandMCPTools(agent.tools)
  return {
    invocationId,
    agentName: agent.name,
    session,
    state: createStateAccessor(session, invocationId),
    agent,
    events: [],
    functionTools: withOutputTool(functionTools as FunctionTool[], outputTool),
    providerTools,
    outputSchema: schema,
    outputMode: mode,
  }
}

export function buildContext(session: Session, agent: Agent, invocationId: string): RenderContext {
  const initial = createRenderContext(session, agent, invocationId)
  let ctx = initial
  for (const renderer of agent.context) {
    const result = renderer(ctx)
    if (result instanceof Promise) {
      throw new Error(
        'Async context renderer used with synchronous buildContext. Use buildContextAsync instead.',
      )
    }
    ctx = result
  }
  return ctx
}

export async function buildContextAsync(
  session: Session,
  agent: Agent,
  invocationId: string,
): Promise<RenderContext> {
  let ctx = await createRenderContextAsync(session, agent, invocationId)
  for (const renderer of agent.context) {
    const result = renderer(ctx)
    ctx = result instanceof Promise ? await result : result
  }
  return ctx
}

/**
 * Renders a Live agent's context renderers against the call session.
 *
 * @returns The rendered context. The Live handler accepts system instructions only.
 */
export async function buildLiveContextAsync<S extends StateSchema>(
  session: Session<S>,
  agent: LiveAgent<S>,
  invocationId: string,
): Promise<RenderContext<S>> {
  let ctx: RenderContext<S> = {
    invocationId,
    agentName: agent.name,
    session,
    state: createStateAccessor<S>(session, invocationId),
    agent,
    events: [],
    functionTools: [],
    providerTools: [],
  }
  for (const renderer of agent.context) ctx = await renderer(ctx)
  return ctx
}
