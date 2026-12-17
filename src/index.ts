import { AsyncLocalStorage } from 'node:async_hooks'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-session-title'
import type {} from '@deepseek-ai/dsh-settings'
import { PERSONA_PREFIX_SECTION } from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type { SubagentActivation, SubagentResult } from '@deepseek-ai/dsh-subagent'
import type { AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import { abortable, withDeadline } from './async.js'
import {
  CouncilRunError,
  runCouncil,
  type ChildOutcome,
  type ChildRequest,
  type CouncilAnswer,
  type CouncilConfig,
  type CouncilQuestion,
  type CouncilRuntime,
} from './council.js'
import { copyForHost, LOCALE_ENTRY_ID, type CouncilCopy } from './locales.js'
import { renderCouncilResult, renderFailureAudit } from './protocol.js'
import type { CatalogFailure, ModelDirectory, ModelRef } from './types.js'

export const name = 'dsh-council'

/** Producer-declared message source; DSH session format V4 rejects the retired `{ kind: 'plugin' }` wrapper. */
export const MESSAGE_SOURCE_KIND = 'dsh-council'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-council': { kind: 'dsh-council' }
  }
}
export const inject = [
  'commands',
  'llm',
  'userQuestions',
  'sessionProjections',
  'sessionTitle',
  'settings',
  'subagents',
  'systemPrompt',
  'tools',
]

export interface Config extends CouncilConfig {}

export const Config: z<Config> = z.object({
  answerMaxTokens: z.number().step(1).min(1).default(16_384),
  reviewMaxTokens: z.number().step(1).min(1).default(16_384),
  arbiterMaxTokens: z.number().step(1).min(1).default(16_384),
  childTimeoutMs: z.number().step(1).min(1).max(2_147_483_647).default(300_000),
  runTimeoutMs: z.number().step(1).min(1).max(2_147_483_647).default(900_000),
  subagentProvider: z.string().default('spawn'),
})

const WEB_TOOLS = ['web_search', 'web_fetch'] as const

interface BlankRetention {
  readonly messageId: string
  consumed: boolean
}

interface ChildStart {
  readonly parent: Agent
  readonly request: ChildRequest
  readonly copy: CouncilCopy
}

/** Read the same blank-session projection that drives DSH's session list. */
function isBlankSession(ctx: Context, agent: Agent, copy: CouncilCopy): boolean {
  const values = ctx.sessionProjections.snapshot(agent.session).values as Record<string, unknown>
  const metadata = values.sessionListMetadata
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)
    || typeof (metadata as Record<string, unknown>).blank !== 'boolean') {
    throw new Error(copy.projectionMissing)
  }
  return (metadata as { blank: boolean }).blank
}

/** Promote a provisional New Session without issuing another model request. */
async function retainBlankCommandSession(
  ctx: Context,
  agent: Agent,
  pending: Map<string, BlankRetention>,
  copy: CouncilCopy,
): Promise<void> {
  const message = createUserMessage({
    content: [],
    source: { kind: MESSAGE_SOURCE_KIND },
  })
  const retention: BlankRetention = { messageId: String(message.id), consumed: false }
  const agentId = String(agent.id)
  pending.set(agentId, retention)
  try {
    agent.followup(message)
    await agent.whenIdle()
  } finally {
    pending.delete(agentId)
  }
  if (!retention.consumed) throw new Error(copy.retentionFailed)
  ctx.sessionTitle.rename(agent.session, copy.sessionTitle)
}

function messageOf(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim() !== '') return error.message
  return fallback
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  return typeof error.code === 'string' ? error.code : undefined
}

function textOf(result: SubagentResult): string {
  return result.output
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('')
}

async function discover(ctx: Context, signal: AbortSignal, timeoutMs: number, copy: CouncilCopy): Promise<ModelDirectory> {
  signal.throwIfAborted()
  const providers = ctx.llm.listProviders()
  const settlements = await Promise.allSettled(providers.map(provider =>
    withDeadline(signal, timeoutMs, copy.catalogTimedOut, () => ctx.llm.listModels(provider.id))))
  signal.throwIfAborted()
  const models: ModelRef[] = []
  const failures: CatalogFailure[] = []
  settlements.forEach((settlement, index) => {
    const provider = providers[index]
    if (provider === undefined) return
    if (settlement.status === 'rejected') {
      failures.push({ provider: provider.id, message: messageOf(settlement.reason, copy.unknownFailure) })
      return
    }
    for (const model of settlement.value) {
      const key = `${provider.id}/${model.id}`
      models.push({
        provider: provider.id,
        providerName: provider.name,
        model: model.id,
        modelName: model.name,
        key,
        optionLabel: `${model.name} — ${provider.name} [${key}]`,
      })
    }
  })
  models.sort((left, right) => left.providerName.localeCompare(right.providerName)
    || left.modelName.localeCompare(right.modelName)
    || left.key.localeCompare(right.key))
  return { models, failures }
}

function answersFromDsh(
  answers: readonly { readonly id: string; readonly selected: readonly string[]; readonly custom?: string }[],
): CouncilAnswer[] {
  return answers.map(answer => ({
    id: answer.id,
    selected: answer.selected,
    ...(answer.custom === undefined ? {} : { custom: answer.custom }),
  }))
}

function questionsForDsh(questions: readonly CouncilQuestion[]): AskUserQuestionItem[] {
  return questions.map(question => ({
    id: question.id,
    question: question.question,
    ...(question.header === undefined ? {} : { header: question.header }),
    ...(question.detail === undefined ? {} : { detail: question.detail }),
    ...(question.options === undefined ? {} : { options: [...question.options] }),
    ...(question.multiSelect === undefined ? {} : { multiSelect: question.multiSelect }),
  }))
}

async function settleRun(run: SubagentActivation, signal: AbortSignal): Promise<ChildOutcome> {
  try {
    const result = await abortable(run.result, signal)
    signal.throwIfAborted()
    return {
      stopReason: result.stopReason,
      text: textOf(result),
      ...(result.structured === undefined ? {} : { structured: result.structured }),
      ...(result.diagnostic === undefined ? {} : { diagnostic: result.diagnostic }),
      childId: String(run.childId),
    }
  } finally {
    await run.dispose()
  }
}

// Structural boundary for the 0.3 root registry, absent from the 0.2 SDK.
interface ToolSource {
  get(name: string, scope?: Agent): { name: string } | undefined
  getAll(scope?: Agent): readonly { name: string }[]
}

interface RootTools extends ToolSource {
  setRoot(root: ToolSource & {
    include(source: ToolSource): () => void
    register(): never
  }): void
}

function hasRoot(tools: unknown): tools is RootTools {
  return typeof (tools as Partial<RootTools> | undefined)?.setRoot === 'function'
}

function limitTools(agent: Agent, allowed: ReadonlySet<string>): void {
  const tools = agent.ctx.tools as unknown as RootTools | {
    definitions(scope: Agent): readonly { name: string }[]
    restrict(filter: { deny: string[] }): void
  }
  if (hasRoot(tools)) {
    // Intersect with the preset's visible names before selecting a child root.
    // Read live registrations through include(), never recurse into ctx.tools.
    const admitted = new Set(tools.getAll(agent).map(tool => tool.name).filter(name => allowed.has(name)))
    let source: ToolSource | undefined
    tools.setRoot({
      include(registry) {
        if (source) throw new Error('Council root already initialized')
        source = registry
        return () => { source = undefined }
      },
      register() { throw new Error('Register through the scoped tools service') },
      get: (name, scope) => admitted.has(name) ? source?.get(name, scope) : undefined,
      getAll: scope => source?.getAll(scope).filter(tool => admitted.has(tool.name)) ?? [],
    })
    return
  }
  // 0.2 restrictions only accept global names. Local calls still hit the guard.
  for (const tool of tools.definitions(agent)) {
    if (allowed.has(tool.name)) continue
    try {
      tools.restrict({ deny: [tool.name] })
    } catch (error) {
      if (!(error instanceof Error && error.message.includes('unknown global tool'))) throw error
    }
  }
}

function runtimeFor(ctx: Context, provider: ReturnType<Context['subagents']['getProvider']>, parent: Agent, config: Config, copy: CouncilCopy, childStarts: AsyncLocalStorage<ChildStart>): CouncilRuntime {
  return {
    discover: signal => discover(ctx, signal, config.childTimeoutMs, copy),
    async ask(questions, signal) {
      const result = await abortable(ctx.userQuestions.ask({
        agent: parent,
        questions: questionsForDsh(questions),
        signal,
      }), signal)
      return answersFromDsh(result.answers)
    },
    async runChild(request: ChildRequest) {
      request.signal.throwIfAborted()
      // The provider can be replaced while the picker is open.
      if (ctx.subagents.getProvider(config.subagentProvider) !== provider) {
        throw new Error(copy.providerCapabilities(config.subagentProvider))
      }
      // DSH 0.2.x: `start()` is provider-internal; callers use managed activations.
      // Persona and tool filtering are no longer start options, so the
      // `agent/created` listener below installs them in the child's own scope.
      const run = await childStarts.run({ parent, request, copy }, () => ctx.subagents.startActivation({
        provider: config.subagentProvider,
        label: request.label,
        prompt: [{ type: 'text', text: request.prompt }],
        parent,
        signal: request.signal,
        delivery: 'caller',
        agentOptions: {
          provider: request.model.provider,
          model: request.model.model,
          maxTokens: request.maxTokens,
        },
        ...(request.outputSchema === undefined ? {} : { outputSchema: request.outputSchema }),
      }))
      return settleRun(run, request.signal)
    },
    random: Math.random,
  }
}

async function executeCouncil(
  ctx: Context,
  config: Config,
  invocation: CommandInvocation,
  lifecycleSignal: AbortSignal,
  blankRetentions: Map<string, BlankRetention>,
  copy: CouncilCopy,
  childStarts: AsyncLocalStorage<ChildStart>,
): Promise<CommandResult> {
  if (invocation.rawInput.trim() !== '') return { kind: 'error', text: copy.usage }
  const signal = AbortSignal.any([invocation.signal, lifecycleSignal])
  let startedBlank = false
  let result: CommandResult
  try {
    signal.throwIfAborted()
    startedBlank = isBlankSession(ctx, invocation.agent, copy)
    const provider = ctx.subagents.getProvider(config.subagentProvider)
    if (provider === undefined) {
      throw new Error(copy.providerMissing(config.subagentProvider))
    }
    // External start-only providers bypass the local agent/created isolation hooks.
    const local = hasRoot(ctx.tools)
      ? 'continuable' in provider && provider.continuable === true
      : 'prepareContinuable' in provider && typeof provider.prepareContinuable === 'function'
    if (!local
      || provider.inheritsParentContext !== false
      || !provider.capabilities.agentOptions
      || !provider.capabilities.outputSchema) {
      throw new Error(copy.providerCapabilities(config.subagentProvider))
    }
    const council = await runCouncil(
      runtimeFor(ctx, provider, invocation.agent, config, copy, childStarts),
      config,
      signal,
      copy,
    )
    result = { kind: 'success', text: renderCouncilResult(council, copy) }
  } catch (error: unknown) {
    const code = errorCode(error)
    if (signal.aborted || code === 'ASK_CANCELLED' || code === 'ASK_ABORTED') {
      return { kind: 'error', text: copy.canceled }
    }
    if (error instanceof CouncilRunError) {
      result = {
        kind: 'error',
        text: renderFailureAudit(error.message, error.directoryFailures, error.failures, copy),
      }
    } else {
      result = { kind: 'error', text: copy.failed(messageOf(error, copy.unknownFailure)) }
    }
  }
  if (signal.aborted) return { kind: 'error', text: copy.canceled }
  if (startedBlank) {
    try {
      // A user may have started an ordinary turn while the council was running.
      if (isBlankSession(ctx, invocation.agent, copy)) {
        await retainBlankCommandSession(ctx, invocation.agent, blankRetentions, copy)
      }
    } catch (error: unknown) {
      return { ...result, text: `${result.text ?? ''}\n\n${copy.failed(messageOf(error, copy.unknownFailure))}` }
    }
  }
  return result
}

export function apply(ctx: Context, config: Config): void {
  for (const key of ['answerMaxTokens', 'reviewMaxTokens', 'arbiterMaxTokens', 'childTimeoutMs', 'runTimeoutMs'] as const) {
    if (!Number.isSafeInteger(config[key]) || config[key] < 1
      || (key.endsWith('TimeoutMs') && config[key] > 2_147_483_647)) {
      throw new Error(`dsh-council: ${key} must be a positive integer within the supported range`)
    }
  }
  if (!config.subagentProvider.trim()) throw new Error('dsh-council: subagentProvider must not be empty')
  if (config.runTimeoutMs < config.childTimeoutMs) {
    throw new Error('dsh-council: runTimeoutMs must be greater than or equal to childTimeoutMs')
  }
  const activeAgents = new Set<string>()
  const activeOperations = new Set<Promise<CommandResult>>()
  const blankRetentions = new Map<string, BlankRetention>()
  const lifecycle = new AbortController()
  const childStarts = new AsyncLocalStorage<ChildStart>()
  // `agent/created` runs after the child joined its parent's preset and before
  // its first step. Install the role persona, hide every inherited non-web tool
  // from the model, and add a final guard: restrictions cannot touch the
  // child's own registrations (e.g. a delegation tool), the guard denies them.
  ctx.on('agent/created', ({ agent }) => {
    const start = childStarts.getStore()
    if (start === undefined || agent.session.header.parentSession !== start.parent.id) return
    const allowed = new Set<string>(WEB_TOOLS)
    if (start.request.outputSchema !== undefined) allowed.add('structured_output')
    agent.ctx.tools.guard(execution => allowed.has(execution.name) ? undefined : start.copy.toolDenied)
    agent.ctx.systemPrompt.section({
      name: PERSONA_PREFIX_SECTION,
      order: agent.ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
      text: start.request.persona,
      interpolate: false,
    })
    limitTools(agent, allowed)
  }, { global: true })
  // A root listener is required: preset-scoped listeners added after Agent
  // creation do not join the already-mounted pre-step chain.
  ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
    const retention = blankRetentions.get(String(agent.id))
    if (retention === undefined) return next()
    // A marker-only turn must not acquire synthetic prompt/skill messages:
    // those would turn session retention into an unintended model request.
    // DSH 0.2.x context plugins (e.g. time context) append messages even to an
    // empty `enter` decision, so reject the step instead: the turn is still
    // opened (the Session stops being blank) but no model request is made and
    // the empty marker is never committed.
    if (messages.length === 1 && String(messages[0]?.id) === retention.messageId) {
      retention.consumed = true
      blankRetentions.delete(String(agent.id))
      return { kind: 'reject' }
    }
    const decision = await next()
    if (decision.kind === 'reject') return decision
    if (!decision.messages.some(message => String(message.id) === retention.messageId)) return decision
    retention.consumed = true
    blankRetentions.delete(String(agent.id))
    return { ...decision, messages: decision.messages.filter(message => String(message.id) !== retention.messageId) }
  }, { global: true, prepend: true })
  const handler = (invocation: CommandInvocation): Promise<CommandResult> => {
    const copy = copyForHost(ctx)
    const agentId = String(invocation.agent.id)
    if (activeAgents.has(agentId)) {
      return Promise.resolve({ kind: 'error', text: copy.alreadyRunning })
    }
    activeAgents.add(agentId)
    const operation = executeCouncil(ctx, config, invocation, lifecycle.signal, blankRetentions, copy, childStarts)
    activeOperations.add(operation)
    const retire = (): void => {
      activeAgents.delete(agentId)
      activeOperations.delete(operation)
    }
    void operation.then(retire, retire)
    return operation
  }

  ctx.effect(function* () {
    yield async () => {
      lifecycle.abort(new Error('dsh-council plugin disposed'))
      await Promise.allSettled(activeOperations)
    }
    let disposeCommand = (): void => {}
    const registerCommand = (): void => {
      disposeCommand()
      const copy = copyForHost(ctx)
      disposeCommand = ctx.commands.register({
        name: 'council',
        description: copy.commandDescription,
        recordInput: false,
        handler,
      })
    }
    registerCommand()
    // DSH 0.2.x emits `settings/document-updated` when a profile entry's form values change.
    const disposeLocaleWatch = ctx.on('settings/document-updated', (namespace) => {
      if (String(namespace) === LOCALE_ENTRY_ID) registerCommand()
    })
    yield () => {
      disposeLocaleWatch()
      disposeCommand()
    }
  }, 'dsh-council lifecycle')
}

export type {
  ArbiterOutput,
  CouncilResult,
  CouncilSelection,
  ModelDirectory,
  ModelRef,
  ReviewerOutput,
} from './types.js'
