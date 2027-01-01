import type {
  IntegrationActionGuard,
  IntegrationActionResult,
  IntegrationGuardContext,
} from './core-types.js'
import type { IntegrationAuditSink } from './audit.js'
import { createIntegrationAuditEvent } from './audit.js'
import { hashJson, matchesJsonHash } from './web-crypto.js'

export interface IntegrationIdempotencyRecord {
  key: string
  requestHash: string
  result: IntegrationActionResult
  createdAt: string
}

export interface IntegrationIdempotencyStore {
  get(key: string): Promise<IntegrationIdempotencyRecord | undefined> | IntegrationIdempotencyRecord | undefined
  put(record: IntegrationIdempotencyRecord): Promise<void> | void
}

export interface IntegrationRateLimitDecision {
  allowed: boolean
  retryAfterMs?: number
  reason?: string
}

export interface IntegrationRateLimiter {
  check(ctx: IntegrationGuardContext): Promise<IntegrationRateLimitDecision> | IntegrationRateLimitDecision
}

export class InMemoryIntegrationIdempotencyStore implements IntegrationIdempotencyStore {
  private readonly records = new Map<string, IntegrationIdempotencyRecord>()

  get(key: string): IntegrationIdempotencyRecord | undefined {
    return this.records.get(key)
  }

  put(record: IntegrationIdempotencyRecord): void {
    this.records.set(record.key, record)
  }
}

export class DefaultIntegrationActionGuard implements IntegrationActionGuard {
  private readonly idempotency: IntegrationIdempotencyStore | undefined
  private readonly audit: IntegrationAuditSink | undefined
  private readonly rateLimiter: IntegrationRateLimiter | undefined
  private readonly requireIdempotencyForMutations: boolean
  private readonly now: () => Date
  /** The call now running under each idempotency key. */
  private readonly running = new Map<string, { requestHash: string; done: Promise<void> }>()

  constructor(options: {
    idempotency?: IntegrationIdempotencyStore
    audit?: IntegrationAuditSink
    rateLimiter?: IntegrationRateLimiter
    requireIdempotencyForMutations?: boolean
    now?: () => Date
  } = {}) {
    this.idempotency = options.idempotency
    this.audit = options.audit
    this.rateLimiter = options.rateLimiter
    this.requireIdempotencyForMutations = options.requireIdempotencyForMutations ?? false
    this.now = options.now ?? (() => new Date())
  }

  async invokeAction(ctx: IntegrationGuardContext, proceed: () => Promise<IntegrationActionResult>): Promise<IntegrationActionResult> {
    const idempotencyKey = ctx.request.idempotencyKey
    if (this.requireIdempotencyForMutations && ctx.action?.risk !== 'read' && !idempotencyKey) {
      return {
        ok: false,
        action: ctx.request.action,
        output: {
          idempotencyRequired: true,
          message: 'State-changing integration actions require an idempotency key.',
        },
      }
    }
    if (!idempotencyKey || !this.idempotency) return this.run(ctx, proceed)
    const identity = requestIdentity(ctx)
    const requestHash = await hashJson(identity)
    // Calls with one key take turns. The next one then replays the saved result, or runs when nothing was saved.
    let earlier = this.running.get(idempotencyKey)
    while (earlier) {
      if (earlier.requestHash !== requestHash) return idempotencyConflict(ctx)
      await earlier.done
      earlier = this.running.get(idempotencyKey)
    }
    const call = this.replayOrRun(ctx, proceed, idempotencyKey, this.idempotency, identity, requestHash)
    const done = call.then(() => undefined, () => undefined)
    this.running.set(idempotencyKey, { requestHash, done })
    try {
      return await call
    } finally {
      this.running.delete(idempotencyKey)
    }
  }

  private async replayOrRun(
    ctx: IntegrationGuardContext,
    proceed: () => Promise<IntegrationActionResult>,
    key: string,
    store: IntegrationIdempotencyStore,
    identity: unknown,
    requestHash: string,
  ): Promise<IntegrationActionResult> {
    const existing = await store.get(key)
    if (existing) {
      if (!await matchesJsonHash(existing.requestHash, identity)) return idempotencyConflict(ctx)
      return {
        ...existing.result,
        metadata: { ...(existing.result.metadata ?? {}), idempotentReplay: true },
      }
    }
    return this.run(ctx, proceed, async (result) => {
      await store.put({ key, requestHash, result, createdAt: this.now().toISOString() })
    })
  }

  private async run(
    ctx: IntegrationGuardContext,
    proceed: () => Promise<IntegrationActionResult>,
    save?: (result: IntegrationActionResult) => Promise<void>,
  ): Promise<IntegrationActionResult> {
    const idempotencyKey = ctx.request.idempotencyKey
    if (ctx.request.dryRun && ctx.action?.risk !== 'read') {
      const result: IntegrationActionResult = {
        ok: true,
        action: ctx.request.action,
        output: { dryRun: true },
        metadata: { dryRun: true },
      }
      await save?.(result)
      return result
    }

    const rateLimit = await this.rateLimiter?.check(ctx)
    if (rateLimit && !rateLimit.allowed) {
      return {
        ok: false,
        action: ctx.request.action,
        output: { rateLimited: true, retryAfterMs: rateLimit.retryAfterMs, message: rateLimit.reason ?? 'Integration rate limit exceeded.' },
      }
    }

    try {
      const result = await proceed()
      if (result.ok) {
        await save?.(result)
      }
      await this.audit?.record(createIntegrationAuditEvent({
        type: result.ok ? 'action.invoked' : 'action.failed',
        actor: ctx.connection.owner,
        connectionId: ctx.connection.id,
        providerId: ctx.connection.providerId,
        connectorId: ctx.connection.connectorId,
        action: ctx.request.action,
        risk: ctx.action?.risk,
        dataClass: ctx.action?.dataClass,
        ok: result.ok,
        metadata: { idempotencyKey, externalId: result.externalId, warnings: result.warnings },
        now: this.now,
      }))
      return result
    } catch (error) {
      await this.audit?.record(createIntegrationAuditEvent({
        type: 'action.failed',
        actor: ctx.connection.owner,
        connectionId: ctx.connection.id,
        providerId: ctx.connection.providerId,
        connectorId: ctx.connection.connectorId,
        action: ctx.request.action,
        risk: ctx.action?.risk,
        dataClass: ctx.action?.dataClass,
        ok: false,
        message: error instanceof Error ? error.message : 'Integration action failed.',
        metadata: { idempotencyKey },
        now: this.now,
      }))
      throw error
    }
  }
}

/** What one idempotency key stands for: the same action on the same connection with equal input. */
function requestIdentity(ctx: IntegrationGuardContext): unknown {
  return {
    connectionId: ctx.connection.id,
    action: ctx.request.action,
    input: ctx.request.input ?? null,
    dryRun: ctx.request.dryRun ?? false,
  }
}

function idempotencyConflict(ctx: IntegrationGuardContext): IntegrationActionResult {
  return {
    ok: false,
    action: ctx.request.action,
    output: { idempotencyConflict: true, message: 'Idempotency key was reused with different integration input.' },
  }
}
