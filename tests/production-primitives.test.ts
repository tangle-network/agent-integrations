import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  ApprovalBackedPolicyEngine,
  DefaultIntegrationActionGuard,
  InMemoryConnectionStore,
  InMemoryIntegrationApprovalStore,
  InMemoryIntegrationAuditStore,
  InMemoryIntegrationEventStore,
  InMemoryIntegrationGrantStore,
  InMemoryIntegrationHealthcheckStore,
  InMemoryIntegrationIdempotencyStore,
  InMemoryIntegrationOAuthStateStore,
  InMemoryIntegrationSecretStore,
  IntegrationError,
  IntegrationHub,
  buildIntegrationBridgeEnvironment,
  buildIntegrationInvocationEnvelope,
  buildIntegrationToolCatalog,
  createConnectionCredentialResolver,
  createConnectorAdapterProvider,
  createCredentialBackedAdapterProvider,
  createDefaultIntegrationPolicyEngine,
  createIntegrationRuntime,
  createMockIntegrationProvider,
  decodeIntegrationBridgePayload,
  dispatchIntegrationInvocation,
  parseIntegrationBridgeEnvironment,
  receiveIntegrationWebhook,
  revokeConnection,
  resolveIntegrationApproval,
  runIntegrationHealthchecks,
  type ConnectorAdapter,
  type ConnectorCredentials,
  type ConnectorInvocation,
  type IntegrationConnection,
  type IntegrationCredentialsRotatedEvent,
  type IntegrationManifest,
  type IntegrationOAuthState,
  type IntegrationProvider,
  type IntegrationSecretStore,
  type StartAuthRequest,
  type CompleteAuthRequest,
  type ResolvedDataSource,
} from '../src/index'

const owner = { type: 'user' as const, id: 'user_1' }
const sandbox = { type: 'sandbox' as const, id: 'sandbox_1' }

describe('production integration primitives', () => {
  it('persists approvals and resumes a write only for the approved subject/action/connection', async () => {
    const approvals = new InMemoryIntegrationApprovalStore()
    const audit = new InMemoryIntegrationAuditStore()
    const store = new InMemoryConnectionStore()
    const provider = createConnectorAdapterProvider({
      adapters: [notesAdapter],
      resolveDataSource: (connection) => sourceFor(connection.id),
    })
    const hub = new IntegrationHub({
      providers: [provider],
      store,
      capabilitySecret: 'secret',
      policy: new ApprovalBackedPolicyEngine({
        base: createDefaultIntegrationPolicyEngine({ now: () => new Date('2026-05-05T00:00:00.000Z') }),
        store: approvals,
        audit,
        now: () => new Date('2026-05-05T00:00:00.000Z'),
        approvalTtlMs: 60_000,
      }),
    })
    await store.put(activeConnection('conn_notes'))
    const capability = await hub.issueCapability({
      subject: sandbox,
      connectionId: 'conn_notes',
      scopes: [],
      allowedActions: ['notes.create'],
      ttlMs: 60_000,
    })

    const blocked = await hub.invokeWithCapability(capability.token, {
      action: 'notes.create',
      input: { title: 'Launch' },
      idempotencyKey: 'write-1',
    })
    const pending = approvals.list({ status: 'pending' })[0]
    await resolveIntegrationApproval({
      store: approvals,
      approvalId: pending.id,
      approved: true,
      resolvedBy: owner,
      audit,
      now: () => new Date('2026-05-05T00:00:01.000Z'),
    })
    const committed = await hub.invokeWithCapability(capability.token, {
      action: 'notes.create',
      input: { title: 'Launch' },
      idempotencyKey: 'write-2',
      metadata: { approvalId: pending.id },
    })
    const mismatched = await hub.invokeWithCapability(capability.token, {
      action: 'notes.create',
      input: { title: 'Different' },
      idempotencyKey: 'write-3',
      metadata: { approvalId: pending.id },
    })

    expect(blocked.ok).toBe(false)
    expect(committed.ok).toBe(true)
    expect(mismatched.ok).toBe(false)
    expect(audit.list({ type: 'approval.requested' })).toHaveLength(2)
    expect(audit.list({ type: 'approval.resolved' })).toHaveLength(1)
  })

  it('checks idempotency before approval policy for write retries', async () => {
    let mutations = 0
    const approvals = new InMemoryIntegrationApprovalStore()
    const audit = new InMemoryIntegrationAuditStore()
    const idempotency = new InMemoryIntegrationIdempotencyStore()
    const store = new InMemoryConnectionStore()
    const provider = createConnectorAdapterProvider({
      adapters: [{
        ...notesAdapter,
        async executeMutation(invocation) {
          mutations += 1
          return { status: 'committed', data: invocation.args, committedAt: 1, idempotentReplay: false }
        },
      }],
      resolveDataSource: (connection) => sourceFor(connection.id),
    })
    const hub = new IntegrationHub({
      providers: [provider],
      store,
      capabilitySecret: 'secret',
      guard: new DefaultIntegrationActionGuard({
        idempotency,
        requireIdempotencyForMutations: true,
      }),
      policy: new ApprovalBackedPolicyEngine({
        base: createDefaultIntegrationPolicyEngine({ now: () => new Date('2026-05-05T00:00:00.000Z') }),
        store: approvals,
        audit,
        now: () => new Date('2026-05-05T00:00:00.000Z'),
      }),
    })
    await store.put(activeConnection('conn_notes'))
    const capability = await hub.issueCapability({
      subject: sandbox,
      connectionId: 'conn_notes',
      scopes: [],
      allowedActions: ['notes.create'],
      ttlMs: 60_000,
    })

    const missingKey = await hub.invokeWithCapability(capability.token, {
      action: 'notes.create',
      input: { title: 'Launch' },
    })
    expect(missingKey).toMatchObject({
      ok: false,
      output: { idempotencyRequired: true },
    })
    expect(approvals.list()).toHaveLength(0)

    const blocked = await hub.invokeWithCapability(capability.token, {
      action: 'notes.create',
      input: { title: 'Launch' },
      idempotencyKey: 'write-idem',
    })
    expect(blocked).toMatchObject({
      ok: false,
      output: { approvalRequired: true },
    })
    expect(await idempotency.get('write-idem')).toBeUndefined()

    const approval = approvals.list({ status: 'pending' })[0]
    await resolveIntegrationApproval({
      store: approvals,
      approvalId: approval.id,
      approved: true,
      resolvedBy: owner,
      audit,
    })
    const committed = await hub.invokeWithCapability(capability.token, {
      action: 'notes.create',
      input: { title: 'Launch' },
      idempotencyKey: 'write-idem',
      metadata: { approvalId: approval.id },
    })
    const replay = await hub.invokeWithCapability(capability.token, {
      action: 'notes.create',
      input: { title: 'Launch' },
      idempotencyKey: 'write-idem',
      metadata: { approvalId: approval.id },
    })
    const conflict = await hub.invokeWithCapability(capability.token, {
      action: 'notes.create',
      input: { title: 'Different' },
      idempotencyKey: 'write-idem',
      metadata: { approvalId: approval.id },
    })

    expect(committed.ok).toBe(true)
    expect(replay.metadata?.idempotentReplay).toBe(true)
    expect(conflict).toMatchObject({
      ok: false,
      output: { idempotencyConflict: true },
    })
    expect(mutations).toBe(1)
  })

  it('treats equal input in another key order as the same request, and runs one of two calls that share a key', async () => {
    const written: unknown[] = []
    let arrived!: () => void
    let finish!: () => void
    const started = new Promise<void>((resolve) => { arrived = resolve })
    const allowed = new Promise<void>((resolve) => { finish = resolve })
    const approvals = new InMemoryIntegrationApprovalStore()
    const idempotency = new InMemoryIntegrationIdempotencyStore()
    const store = new InMemoryConnectionStore()
    const hub = new IntegrationHub({
      providers: [createConnectorAdapterProvider({
        adapters: [{
          ...notesAdapter,
          async executeMutation(invocation) {
            written.push(invocation.args)
            arrived()
            await allowed
            return { status: 'committed', data: invocation.args, committedAt: 1, idempotentReplay: false }
          },
        }],
        resolveDataSource: (connection) => sourceFor(connection.id),
      })],
      store,
      capabilitySecret: 'secret',
      guard: new DefaultIntegrationActionGuard({ idempotency, requireIdempotencyForMutations: true }),
      policy: new ApprovalBackedPolicyEngine({ base: createDefaultIntegrationPolicyEngine(), store: approvals }),
    })
    await store.put(activeConnection('conn_notes'))
    const capability = await hub.issueCapability({
      subject: sandbox,
      connectionId: 'conn_notes',
      scopes: [],
      allowedActions: ['notes.create'],
      ttlMs: 60_000,
    })
    const create = (input: unknown, idempotencyKey: string, approvalId?: string) =>
      hub.invokeWithCapability(capability.token, {
        action: 'notes.create',
        input,
        idempotencyKey,
        ...(approvalId ? { metadata: { approvalId } } : {}),
      })
    const input = { title: 'Launch', tags: [{ name: 'a', rank: 1 }] }
    const reordered = { tags: [{ rank: 1, name: 'a' }], title: 'Launch' }

    await create(input, 'write')
    const approvalId = approvals.list({ status: 'pending' })[0]!.id
    await resolveIntegrationApproval({ store: approvals, approvalId, approved: true, resolvedBy: owner })
    // A reordered list is another request, so this approval does not cover it.
    expect(await create({ ...input, tags: [{ name: 'b', rank: 1 }] }, 'other', approvalId)).toMatchObject({
      output: { approvalRequired: true },
    })

    const first = create(reordered, 'write', approvalId)
    await started
    const second = create(input, 'write', approvalId)
    expect(await create({ title: 'Different' }, 'write', approvalId)).toMatchObject({
      ok: false,
      output: { idempotencyConflict: true },
    })
    finish()
    expect(await first).toMatchObject({ ok: true })
    expect(await second).toMatchObject({ ok: true, metadata: { idempotentReplay: true } })
    expect(written).toEqual([reordered])
  })

  it('runs the next call with the same key when the one before it failed', async () => {
    const guard = new DefaultIntegrationActionGuard({ idempotency: new InMemoryIntegrationIdempotencyStore() })
    const ctx = {
      connection: activeConnection('conn_notes'),
      request: { connectionId: 'conn_notes', action: 'notes.create', input: { title: 'A' }, idempotencyKey: 'retry' },
    }
    let calls = 0
    const proceed = async () => {
      const call = ++calls
      // Without turns, all three calls would be in flight here.
      await new Promise((resolve) => setTimeout(resolve, 5))
      if (call === 1) throw new Error('provider unavailable')
      return { ok: true, action: 'notes.create', output: call }
    }
    const results = await Promise.allSettled([1, 2, 3].map(() => guard.invokeAction(ctx, proceed)))
    const saved = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : [])
    expect(saved.map((result) => result.output)).toEqual([2, 2])
    expect(saved.filter((result) => result.metadata?.idempotentReplay)).toHaveLength(1)
    expect(calls).toBe(2)
  })

  it('still accepts the hashes that 1.0.17 stored', async () => {
    const input = { title: 'Launch', body: 'Text' }
    const earlier = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('base64url')
    const idempotency = new InMemoryIntegrationIdempotencyStore()
    idempotency.put({
      key: 'saved',
      requestHash: earlier({ connectionId: 'conn_notes', action: 'notes.create', input, dryRun: false }),
      result: { ok: true, action: 'notes.create', output: 'saved' },
      createdAt: '2026-12-31T00:00:00.000Z',
    })
    const approvals = new InMemoryIntegrationApprovalStore()
    const policy = new ApprovalBackedPolicyEngine({ base: createDefaultIntegrationPolicyEngine(), store: approvals })
    const ctx = {
      connection: activeConnection('conn_notes'),
      request: { connectionId: 'conn_notes', action: 'notes.create', input, idempotencyKey: 'saved' },
      action: { id: 'notes.create', title: 'Create', risk: 'write' as const, requiredScopes: [], dataClass: 'private' as const },
      subject: sandbox,
    }
    const replay = await new DefaultIntegrationActionGuard({ idempotency })
      .invokeAction(ctx, async () => { throw new Error('must not run again') })
    expect(replay).toMatchObject({ output: 'saved', metadata: { idempotentReplay: true } })

    await policy.decide(ctx)
    const pending = approvals.list()[0]!
    approvals.put({ ...pending, status: 'approved', metadata: { inputHash: earlier(input) } })
    const approved = { ...ctx, request: { ...ctx.request, metadata: { approvalId: pending.id } } }
    expect(await policy.decide(approved)).toMatchObject({ decision: 'allow' })
  })

  it('guards idempotency, dry-run mutations, and audit records', async () => {
    let calls = 0
    const audit = new InMemoryIntegrationAuditStore()
    const guard = new DefaultIntegrationActionGuard({
      idempotency: new InMemoryIntegrationIdempotencyStore(),
      audit,
      now: () => new Date('2026-05-05T00:00:00.000Z'),
    })
    const ctx = {
      connection: activeConnection('conn_notes'),
      request: { connectionId: 'conn_notes', action: 'notes.create', input: { title: 'A' }, idempotencyKey: 'idem-1' },
      action: { id: 'notes.create', title: 'Create', risk: 'write' as const, requiredScopes: [], dataClass: 'private' as const },
    }

    const first = await guard.invokeAction(ctx, async () => {
      calls += 1
      return { ok: true, action: 'notes.create', output: { id: 'note_1' } }
    })
    const replay = await guard.invokeAction(ctx, async () => {
      calls += 1
      return { ok: true, action: 'notes.create', output: { id: 'note_2' } }
    })
    const drift = await guard.invokeAction({
      ...ctx,
      request: { ...ctx.request, input: { title: 'B' } },
    }, async () => {
      calls += 1
      return { ok: true, action: 'notes.create' }
    })
    const dryRun = await guard.invokeAction({
      ...ctx,
      request: { ...ctx.request, idempotencyKey: 'idem-2', dryRun: true },
    }, async () => {
      calls += 1
      return { ok: true, action: 'notes.create' }
    })

    expect(calls).toBe(1)
    expect(first.ok).toBe(true)
    expect(replay.metadata?.idempotentReplay).toBe(true)
    expect(drift.ok).toBe(false)
    expect(dryRun.metadata?.dryRun).toBe(true)
    expect(audit.list({ type: 'action.invoked' })).toHaveLength(1)
  })

  it('can require idempotency keys for state-changing actions', async () => {
    const guard = new DefaultIntegrationActionGuard({
      idempotency: new InMemoryIntegrationIdempotencyStore(),
      requireIdempotencyForMutations: true,
    })
    const ctx = {
      connection: activeConnection('conn_notes'),
      request: { connectionId: 'conn_notes', action: 'notes.create', input: { title: 'A' } },
      action: { id: 'notes.create', title: 'Create', risk: 'write' as const, requiredScopes: [], dataClass: 'private' as const },
    }

    const missingKey = await guard.invokeAction(ctx, async () => ({ ok: true, action: 'notes.create' }))
    const withKey = await guard.invokeAction({
      ...ctx,
      request: { ...ctx.request, idempotencyKey: 'idem-required' },
    }, async () => ({ ok: true, action: 'notes.create' }))

    expect(missingKey).toMatchObject({
      ok: false,
      output: { idempotencyRequired: true },
    })
    expect(withKey.ok).toBe(true)
  })

  it('refreshes expired oauth credentials without exposing raw secrets in connection records', async () => {
    const secrets = new InMemoryIntegrationSecretStore()
    const connections = new InMemoryConnectionStore()
    const connection = activeConnection('conn_notes', {
      secretRef: { provider: 'vault', id: 'secret_1' },
      expiresAt: '2026-05-04T00:00:00.000Z',
    })
    await connections.put(connection)
    await secrets.put(connection.secretRef!, {
      kind: 'oauth2',
      accessToken: 'old',
      refreshToken: 'refresh',
      expiresAt: Date.parse('2026-05-04T00:00:00.000Z'),
    })
    const resolver = createConnectionCredentialResolver({
      secrets,
      connections,
      adapters: [refreshingAdapter],
      now: () => new Date('2026-05-05T00:00:00.000Z'),
    })

    const source = await resolver(connection)
    const updated = await connections.get(connection.id)

    expect(source.credentials).toMatchObject({ kind: 'oauth2', accessToken: 'new' })
    expect(updated?.secretRef).toEqual({ provider: 'vault', id: 'secret_1' })
    expect(JSON.stringify(updated)).not.toContain('new')
  })

  it('coalesces concurrent expired credential refreshes and updates every waiting connection', async () => {
    const backingSecrets = new InMemoryIntegrationSecretStore()
    let blockPersistence = false
    let markPersistenceStarted: (() => void) | undefined
    const persistenceStarted = new Promise<void>((resolve) => {
      markPersistenceStarted = resolve
    })
    let releasePersistence: (() => void) | undefined
    const persistenceBlocked = new Promise<void>((resolve) => {
      releasePersistence = resolve
    })
    const secrets: IntegrationSecretStore = {
      get: (ref) => backingSecrets.get(ref),
      async put(ref, credentials) {
        if (blockPersistence) {
          markPersistenceStarted?.()
          await persistenceBlocked
        }
        backingSecrets.put(ref, credentials)
      },
      delete: (ref) => backingSecrets.delete(ref),
    }
    const connections = new InMemoryConnectionStore()
    const secretRef = { provider: 'vault', id: 'shared_refresh' }
    const firstConnection = activeConnection('conn_notes_first', {
      secretRef,
      expiresAt: '2026-05-04T00:00:00.000Z',
    })
    const secondConnection = activeConnection('conn_notes_second', {
      secretRef,
      expiresAt: '2026-05-04T00:00:00.000Z',
    })
    await connections.put(firstConnection)
    await connections.put(secondConnection)
    await secrets.put(secretRef, {
      kind: 'oauth2',
      accessToken: 'old-access',
      refreshToken: 'old-refresh',
      expiresAt: Date.parse('2026-05-04T00:00:00.000Z'),
    })
    blockPersistence = true

    let refreshCalls = 0
    let markRefreshStarted: (() => void) | undefined
    const refreshStarted = new Promise<void>((resolve) => {
      markRefreshStarted = resolve
    })
    let releaseRefresh: (() => void) | undefined
    const refreshBlocked = new Promise<void>((resolve) => {
      releaseRefresh = resolve
    })
    const adapter: ConnectorAdapter = {
      ...notesAdapter,
      async refreshToken(credentials) {
        refreshCalls += 1
        expect(credentials).toMatchObject({
          kind: 'oauth2',
          refreshToken: 'old-refresh',
        })
        markRefreshStarted?.()
        await refreshBlocked
        return {
          kind: 'oauth2',
          accessToken: 'shared-access',
          refreshToken: 'rotated-refresh',
          expiresAt: Date.parse('2026-05-06T00:00:00.000Z'),
        }
      },
    }
    const resolver = createConnectionCredentialResolver({
      secrets,
      connections,
      adapters: [adapter],
      now: () => new Date('2026-05-05T00:00:00.000Z'),
    })

    const first = resolver(firstConnection)
    let firstResolved = false
    void first.then(
      () => { firstResolved = true },
      () => undefined,
    )
    await refreshStarted
    const second = resolver(secondConnection)
    await Promise.resolve()
    expect(refreshCalls).toBe(1)
    releaseRefresh?.()
    await persistenceStarted
    await Promise.resolve()
    expect(firstResolved).toBe(false)
    expect(await backingSecrets.get(secretRef)).toMatchObject({
      accessToken: 'old-access',
      refreshToken: 'old-refresh',
    })
    releasePersistence?.()

    const [firstSource, secondSource] = await Promise.all([first, second])
    expect(refreshCalls).toBe(1)
    expect(firstSource.credentials).toEqual(secondSource.credentials)
    expect(firstSource.credentials).toMatchObject({
      kind: 'oauth2',
      accessToken: 'shared-access',
      refreshToken: 'rotated-refresh',
    })
    expect(await backingSecrets.get(secretRef)).toEqual(firstSource.credentials)
    expect(await connections.get(firstConnection.id)).toMatchObject({
      status: 'active',
      expiresAt: '2026-05-06T00:00:00.000Z',
    })
    expect(await connections.get(secondConnection.id)).toMatchObject({
      status: 'active',
      expiresAt: '2026-05-06T00:00:00.000Z',
    })
  })

  it('clears a failed shared refresh and preserves each connection error transition', async () => {
    const secrets = new InMemoryIntegrationSecretStore()
    const connections = new InMemoryConnectionStore()
    const secretRef = { provider: 'vault', id: 'failed_shared_refresh' }
    const firstConnection = activeConnection('conn_failed_refresh_first', { secretRef })
    const secondConnection = activeConnection('conn_failed_refresh_second', { secretRef })
    await connections.put(firstConnection)
    await connections.put(secondConnection)
    await secrets.put(secretRef, {
      kind: 'oauth2',
      accessToken: 'expired-access',
      refreshToken: 'retryable-refresh',
      expiresAt: Date.parse('2026-05-04T00:00:00.000Z'),
    })

    let refreshCalls = 0
    let failRefresh = true
    let markRefreshStarted: (() => void) | undefined
    const refreshStarted = new Promise<void>((resolve) => {
      markRefreshStarted = resolve
    })
    let releaseRefresh: (() => void) | undefined
    const refreshBlocked = new Promise<void>((resolve) => {
      releaseRefresh = resolve
    })
    const adapter: ConnectorAdapter = {
      ...notesAdapter,
      async refreshToken() {
        refreshCalls += 1
        if (failRefresh) {
          markRefreshStarted?.()
          await refreshBlocked
          throw new Error('provider rejected refresh')
        }
        return {
          kind: 'oauth2',
          accessToken: 'recovered-access',
          refreshToken: 'recovered-refresh',
          expiresAt: Date.parse('2026-05-06T00:00:00.000Z'),
        }
      },
    }
    const markedErrors: string[] = []
    const resolver = createConnectionCredentialResolver({
      secrets,
      connections,
      adapters: [adapter],
      now: () => new Date('2026-05-05T00:00:00.000Z'),
      markConnectionError: (connection) => {
        markedErrors.push(connection.id)
      },
    })

    const first = resolver(firstConnection)
    await refreshStarted
    const second = resolver(secondConnection)
    await Promise.resolve()
    expect(refreshCalls).toBe(1)
    releaseRefresh?.()
    const failures = await Promise.allSettled([first, second])

    expect(failures.map((result) => result.status)).toEqual([
      'rejected',
      'rejected',
    ])
    expect(markedErrors.sort()).toEqual([
      firstConnection.id,
      secondConnection.id,
    ].sort())
    expect(await connections.get(firstConnection.id)).toMatchObject({ status: 'expired' })
    expect(await connections.get(secondConnection.id)).toMatchObject({ status: 'expired' })
    expect(await secrets.get(secretRef)).toMatchObject({
      accessToken: 'expired-access',
      refreshToken: 'retryable-refresh',
    })

    failRefresh = false
    await expect(resolver(firstConnection)).resolves.toMatchObject({
      credentials: {
        accessToken: 'recovered-access',
        refreshToken: 'recovered-refresh',
      },
    })
    expect(refreshCalls).toBe(2)
    expect(await connections.get(firstConnection.id)).toMatchObject({ status: 'active' })
  })

  it('does not resurrect a secret or connection revoked during refresh', async () => {
    const secrets = new InMemoryIntegrationSecretStore()
    const connections = new InMemoryConnectionStore()
    const secretRef = { provider: 'vault', id: 'revoked_during_refresh' }
    const connection = activeConnection('conn_revoked_during_refresh', { secretRef })
    await connections.put(connection)
    await secrets.put(secretRef, {
      kind: 'oauth2',
      accessToken: 'expired-access',
      refreshToken: 'revoked-refresh',
      expiresAt: Date.parse('2026-05-04T00:00:00.000Z'),
    })

    let markRefreshStarted: (() => void) | undefined
    const refreshStarted = new Promise<void>((resolve) => {
      markRefreshStarted = resolve
    })
    let releaseRefresh: (() => void) | undefined
    const refreshBlocked = new Promise<void>((resolve) => {
      releaseRefresh = resolve
    })
    const adapter: ConnectorAdapter = {
      ...notesAdapter,
      async refreshToken() {
        markRefreshStarted?.()
        await refreshBlocked
        return {
          kind: 'oauth2',
          accessToken: 'must-not-resurrect',
          refreshToken: 'must-not-resurrect-either',
          expiresAt: Date.parse('2026-05-06T00:00:00.000Z'),
        }
      },
    }
    const resolver = createConnectionCredentialResolver({
      secrets,
      connections,
      adapters: [adapter],
      now: () => new Date('2026-05-05T00:00:00.000Z'),
    })

    const resolving = resolver(connection)
    await refreshStarted
    await revokeConnection({
      connection,
      connections,
      secrets,
      now: () => new Date('2026-05-05T00:00:01.000Z'),
    })
    expect(await connections.get(connection.id)).toMatchObject({ status: 'revoked' })
    expect(await secrets.get(secretRef)).toBeUndefined()

    releaseRefresh?.()
    await expect(resolving).rejects.toThrow(/revoked during credential refresh/)
    expect(await connections.get(connection.id)).toMatchObject({ status: 'revoked' })
    expect(await secrets.get(secretRef)).toBeUndefined()
  })

  it('InMemoryIntegrationOAuthStateStore enforces single-use + expiry and returns typed outcomes', async () => {
    const store = new InMemoryIntegrationOAuthStateStore()
    const record: IntegrationOAuthState = {
      state: 'state_abc',
      providerId: 'first-party',
      connectorId: 'gmail',
      owner,
      requestedScopes: ['email.read'],
      redirectUri: 'https://app.example/callback',
      expiresAt: Date.now() + 60_000,
    }
    await store.put(record)

    const first = await store.consume('state_abc')
    expect(first).toEqual({ ok: true, state: record })
    // Single-use: a second consume of the same state is a miss, not a throw.
    expect(await store.consume('state_abc')).toEqual({ ok: false, reason: 'unknown' })
    // Unknown state.
    expect(await store.consume('never-issued')).toEqual({ ok: false, reason: 'unknown' })

    // Expired record reads as a miss with reason 'expired'.
    await store.put({ ...record, state: 'state_old', expiresAt: Date.now() - 1 })
    expect(await store.consume('state_old')).toEqual({ ok: false, reason: 'expired' })
  })

  it('IntegrationHub stashes single-use OAuth state at startAuth and guards completeAuth against CSRF/replay', async () => {
    const oauthStateStore = new InMemoryIntegrationOAuthStateStore()
    const hub = new IntegrationHub({
      providers: [createMockIntegrationProvider()],
      store: new InMemoryConnectionStore(),
      capabilitySecret: 'secret',
      oauthStateStore,
    })

    const start = await hub.startAuth('mock', {
      connectorId: 'gmail',
      owner,
      requestedScopes: ['email.read'],
      redirectUri: 'https://app.example/callback',
      state: 'state_csrf',
    })

    // A completeAuth carrying a state never issued is rejected (CSRF guard).
    await expect(hub.completeAuth('mock', {
      connectorId: 'gmail',
      owner,
      code: 'code',
      state: 'forged-state',
      redirectUri: 'https://app.example/callback',
    })).rejects.toBeInstanceOf(IntegrationError)

    // The legitimate callback succeeds and consumes the state.
    const connection = await hub.completeAuth('mock', {
      connectorId: 'gmail',
      owner,
      code: 'code',
      state: start.state,
      redirectUri: 'https://app.example/callback',
    })
    expect(connection.status).toBe('active')

    // Replaying the same state (single-use) is rejected.
    await expect(hub.completeAuth('mock', {
      connectorId: 'gmail',
      owner,
      code: 'code',
      state: start.state,
      redirectUri: 'https://app.example/callback',
    })).rejects.toMatchObject({ code: 'capability_invalid' })
  })

  it('completeAuth rejects a redirect-uri mismatch between start and callback', async () => {
    const hub = new IntegrationHub({
      providers: [createMockIntegrationProvider()],
      store: new InMemoryConnectionStore(),
      capabilitySecret: 'secret',
    })
    const start = await hub.startAuth('mock', {
      connectorId: 'gmail',
      owner,
      requestedScopes: ['email.read'],
      redirectUri: 'https://app.example/callback',
      state: 'state_redir',
    })

    await expect(hub.completeAuth('mock', {
      connectorId: 'gmail',
      owner,
      code: 'code',
      state: start.state,
      redirectUri: 'https://evil.example/callback',
    })).rejects.toMatchObject({ code: 'capability_invalid' })
  })

  it.each([
    ['omitted', undefined],
    ['required', 'required'],
    ['supported', 'supported'],
  ] as const)('IntegrationHub owns the %s PKCE verifier and pins start-time context', async (_label, mode) => {
    let startRequest: StartAuthRequest | undefined
    let completeRequest: CompleteAuthRequest | undefined
    const provider: IntegrationProvider = {
      id: 'pkce-provider',
      kind: 'custom',
      listConnectors: () => [{
        id: 'pkce-demo',
        providerId: 'pkce-provider',
        title: 'PKCE Demo',
        category: 'other',
        auth: 'oauth2',
        scopes: [],
        actions: [],
        metadata: mode ? { oauthPkce: mode } : {},
      }],
      startAuth(request) {
        startRequest = request
        return {
          providerId: 'pkce-provider',
          connectorId: request.connectorId,
          authUrl: `https://idp.example/authorize?state=${request.state}`,
          state: request.state ?? 'generated-state',
        }
      },
      completeAuth(request) {
        completeRequest = request
        return {
          id: 'conn_pkce',
          owner: request.owner,
          providerId: 'pkce-provider',
          connectorId: request.connectorId,
          status: 'active',
          grantedScopes: [],
          createdAt: new Date(0).toISOString(),
          updatedAt: new Date(0).toISOString(),
          metadata: request.metadata,
        }
      },
      invokeAction: async (_connection, request) => ({ ok: true, action: request.action }),
    }
    const hub = new IntegrationHub({
      providers: [provider],
      store: new InMemoryConnectionStore(),
      capabilitySecret: 'secret',
    })
    const callerChallenge = 'x'.repeat(43)
    const callerVerifier = 'y'.repeat(64)

    const started = await hub.startAuth('pkce-provider', {
      connectorId: 'pkce-demo',
      owner,
      requestedScopes: [],
      redirectUri: 'https://app.example/callback',
      state: `state_${_label}`,
      codeChallenge: callerChallenge,
      metadata: { shop: 'pinned-shop' },
    })
    expect(startRequest?.codeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(startRequest?.codeChallenge).not.toBe(callerChallenge)
    expect(started).not.toHaveProperty('codeVerifier')

    const connection = await hub.completeAuth('pkce-provider', {
      connectorId: 'pkce-demo',
      owner: { type: 'user', id: 'attacker-owner' },
      code: 'authorization-code',
      state: started.state,
      redirectUri: 'https://app.example/callback',
      codeVerifier: callerVerifier,
      metadata: { shop: 'tampered-shop', realmId: 'realm-from-callback' },
    })
    const verifier = completeRequest?.codeVerifier
    expect(verifier).toMatch(/^[A-Za-z0-9._~-]{43,128}$/)
    expect(verifier).not.toBe(callerVerifier)
    expect(createHash('sha256').update(verifier!).digest('base64url')).toBe(
      startRequest?.codeChallenge,
    )
    expect(completeRequest?.owner).toEqual(owner)
    expect(completeRequest?.metadata).toEqual({
      shop: 'pinned-shop',
      realmId: 'realm-from-callback',
    })
    expect(connection.owner).toEqual(owner)
  })

  it('surfaces rotated credentials through the invoke path so the host re-persists them', async () => {
    const secrets = new InMemoryIntegrationSecretStore()
    const connections = new InMemoryConnectionStore()
    const secretRef = { provider: 'vault', id: 'secret_rot' }
    const connection = activeConnection('conn_rot', {
      connectorId: 'rotating',
      secretRef,
    })
    await connections.put(connection)
    // Persisted envelope: an already-expired access token with a refresh token.
    await secrets.put(secretRef, {
      kind: 'oauth2',
      accessToken: 'stale',
      refreshToken: 'refresh-1',
      expiresAt: Date.parse('2026-05-04T00:00:00.000Z'),
    })

    const hostEvents: IntegrationCredentialsRotatedEvent[] = []
    const provider = createCredentialBackedAdapterProvider({
      adapters: [rotatingAdapter],
      secrets,
      connections,
      now: () => new Date('2026-05-05T00:00:00.000Z'),
      onCredentialsRotated: (event) => { hostEvents.push(event) },
    })
    const hub = new IntegrationHub({
      providers: [provider],
      store: connections,
      capabilitySecret: 'secret',
      now: () => new Date('2026-05-05T00:00:00.000Z'),
    })
    const capability = await hub.issueCapability({
      subject: sandbox,
      connectionId: 'conn_rot',
      scopes: [],
      allowedActions: ['rotating.read'],
      ttlMs: 60_000,
    })

    const result = await hub.invokeWithCapability(capability.token, {
      action: 'rotating.read',
      input: {},
    })

    expect(result.ok).toBe(true)
    // The adapter rotated the token; the credential-backed provider re-persisted
    // the rotated envelope to the secret store, and the host callback fired.
    expect(hostEvents).toHaveLength(1)
    expect(hostEvents[0].secretRef).toEqual(secretRef)
    expect(hostEvents[0].credentials).toMatchObject({ kind: 'oauth2', accessToken: 'rotated', refreshToken: 'refresh-2' })
    const persisted = await secrets.get(secretRef)
    expect(persisted).toMatchObject({ kind: 'oauth2', accessToken: 'rotated', refreshToken: 'refresh-2' })
    // The connection record was refreshed but never carries the raw token.
    const updated = await connections.get('conn_rot')
    expect(updated?.status).toBe('active')
    expect(JSON.stringify(updated)).not.toContain('rotated')
  })

  it.each([
    ['rotating.read', 'read'],
    ['rotating.write', 'mutation'],
  ])('persists rotated credentials when a later %s action fails', async (action, failureKind) => {
    const secrets = new InMemoryIntegrationSecretStore()
    const connections = new InMemoryConnectionStore()
    const secretRef = { provider: 'vault', id: `secret_failed_${failureKind}` }
    const connection = activeConnection(`conn_failed_${failureKind}`, {
      connectorId: 'rotating',
      secretRef,
    })
    await connections.put(connection)
    await secrets.put(secretRef, {
      kind: 'oauth2',
      accessToken: 'stale',
      refreshToken: 'refresh-1',
      expiresAt: Date.parse('2026-05-04T00:00:00.000Z'),
    })
    const hostEvents: IntegrationCredentialsRotatedEvent[] = []
    const provider = createCredentialBackedAdapterProvider({
      adapters: [rotatingAdapter],
      secrets,
      connections,
      now: () => new Date('2026-05-05T00:00:00.000Z'),
      onCredentialsRotated: (event) => { hostEvents.push(event) },
    })

    await expect(provider.invokeAction(connection, {
      connectionId: connection.id,
      action,
      input: { fail: true },
    })).rejects.toThrow(`forced ${failureKind} failure`)

    expect(hostEvents).toHaveLength(1)
    expect(hostEvents[0]).toMatchObject({
      connection: { id: connection.id },
      secretRef,
      credentials: {
        kind: 'oauth2',
        accessToken: 'rotated',
        refreshToken: 'refresh-2',
        expiresAt: expect.any(Number),
      },
    })
    expect(await secrets.get(secretRef)).toEqual(hostEvents[0]?.credentials)
  })

  it('handles a fast rotation persistence rejection when an adapter ignores the callback promise', async () => {
    const adapter: ConnectorAdapter = {
      ...notesAdapter,
      manifest: {
        ...notesAdapter.manifest,
        kind: 'rotation-callback-not-awaited',
      },
      async executeRead(invocation) {
        invocation.onCredentialsRotated?.({
          kind: 'oauth2',
          accessToken: 'rotated-access',
          refreshToken: 'rotated-refresh',
        })
        await new Promise((resolve) => setTimeout(resolve, 25))
        return { data: {}, fetchedAt: 1 }
      },
    }
    const connection = activeConnection('conn_rotation_rejection', {
      connectorId: 'rotation-callback-not-awaited',
    })
    const provider = createConnectorAdapterProvider({
      adapters: [adapter],
      resolveDataSource: () => sourceFor(connection.id),
      onCredentialsRotated: async () => {
        throw new Error('persist failed')
      },
    })
    const unhandled: unknown[] = []
    const captureUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on('unhandledRejection', captureUnhandled)
    try {
      await expect(provider.invokeAction(connection, {
        connectionId: connection.id,
        action: 'notes.search',
        input: {},
      })).rejects.toThrow('persist failed')
      await new Promise((resolve) => setImmediate(resolve))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', captureUnhandled)
    }
  })

  it('builds bridge env payloads that sandboxes and executor-style CLIs can consume', async () => {
    const store = new InMemoryConnectionStore()
    const hub = new IntegrationHub({
      providers: [createConnectorAdapterProvider({ adapters: [notesAdapter], resolveDataSource: (connection) => sourceFor(connection.id) })],
      store,
      capabilitySecret: 'secret',
    })
    const grants = new InMemoryIntegrationGrantStore()
    const runtime = createIntegrationRuntime({ hub, grants })
    await store.put(activeConnection('conn_notes'))
    await runtime.createGrants({ manifest: notesManifest, owner, grantee: { type: 'app', id: 'notes-app' } })
    const bundle = await runtime.buildSandboxBundle({
      owner,
      manifestId: notesManifest.id,
      grantee: { type: 'app', id: 'notes-app' },
      subject: sandbox,
      ttlMs: 60_000,
    })

    const env = buildIntegrationBridgeEnvironment(bundle)
    const parsed = parseIntegrationBridgeEnvironment(env)
    const decoded = decodeIntegrationBridgePayload(env.TANGLE_INTEGRATION_BUNDLE)

    expect(parsed.tools[0].capabilityToken.length).toBeGreaterThan(20)
    expect(decoded.tools[0]).toMatchObject({ action: 'notes.search', connectorId: 'notes' })
  })

  it('healthchecks active and broken connections with optional live tests', async () => {
    const registryHub = new IntegrationHub({
      providers: [createConnectorAdapterProvider({ adapters: [notesAdapter], resolveDataSource: (connection) => sourceFor(connection.id) })],
      store: new InMemoryConnectionStore(),
      capabilitySecret: 'secret',
    })
    const registry = await registryHub.listRegistry()
    const healthStore = new InMemoryIntegrationHealthcheckStore()

    const [healthy, revoked] = await runIntegrationHealthchecks({
      connections: [activeConnection('conn_notes'), { ...activeConnection('conn_bad'), status: 'revoked' }],
      registry,
      store: healthStore,
      test: () => true,
      now: () => new Date('2026-05-05T00:00:00.000Z'),
    })

    expect(healthy.status).toBe('healthy')
    expect(revoked.status).toBe('unhealthy')
    expect(healthStore.list()).toHaveLength(2)
  })

  it('receives webhooks, rejects bad signatures, and dedupes provider events', async () => {
    const store = new InMemoryIntegrationEventStore()
    const source = sourceFor('conn_notes')
    const invalid = await receiveIntegrationWebhook({
      adapter: webhookAdapter,
      source,
      rawBody: '{"id":"evt_1"}',
      headers: { 'x-test-signature': 'bad' },
      store,
    })
    const first = await receiveIntegrationWebhook({
      adapter: webhookAdapter,
      source,
      rawBody: '{"id":"evt_1"}',
      headers: { 'x-test-signature': 'ok' },
      store,
      now: () => new Date('2026-05-05T00:00:00.000Z'),
    })
    const second = await receiveIntegrationWebhook({
      adapter: webhookAdapter,
      source,
      rawBody: '{"id":"evt_1"}',
      headers: { 'x-test-signature': 'ok' },
      store,
      now: () => new Date('2026-05-05T00:00:01.000Z'),
    })

    expect(invalid.status).toBe(401)
    expect(first.received).toHaveLength(1)
    expect(second.duplicates).toHaveLength(1)
    expect(store.list()).toHaveLength(1)
  })

  it('fails closed for unsigned webhook adapters unless explicitly allowed', async () => {
    const store = new InMemoryIntegrationEventStore()
    const source = sourceFor('conn_notes')
    const unsignedAdapter: ConnectorAdapter = {
      ...notesAdapter,
      async handleInboundEvent(input) {
        const body = JSON.parse(input.rawBody) as { id: string }
        return {
          events: [{
            eventType: 'note.created',
            providerEventId: body.id,
            payload: { id: body.id },
          }],
        }
      },
    }

    const rejected = await receiveIntegrationWebhook({
      adapter: unsignedAdapter,
      source,
      rawBody: '{"id":"evt_unsigned"}',
      headers: {},
      store,
    })
    const allowed = await receiveIntegrationWebhook({
      adapter: unsignedAdapter,
      source,
      rawBody: '{"id":"evt_unsigned"}',
      headers: {},
      store,
      allowUnsignedWebhook: true,
    })

    expect(rejected.status).toBe(401)
    expect(allowed.received).toHaveLength(1)
  })

  it('dispatches sandbox invocation envelopes through the hub and normalizes failures', async () => {
    const store = new InMemoryConnectionStore()
    const provider = createConnectorAdapterProvider({
      adapters: [notesAdapter],
      resolveDataSource: (connection) => sourceFor(connection.id),
    })
    const hub = new IntegrationHub({ providers: [provider], store, capabilitySecret: 'secret' })
    await store.put(activeConnection('conn_notes'))
    const [tool] = buildIntegrationToolCatalog(await provider.listConnectors())
    const capability = await hub.issueCapability({
      subject: sandbox,
      connectionId: 'conn_notes',
      scopes: [],
      allowedActions: ['notes.search'],
      ttlMs: 60_000,
    })
    const envelope = buildIntegrationInvocationEnvelope({
      capabilityToken: capability.token,
      toolName: tool.name,
      args: { q: 'launch' },
      idempotencyKey: 'search-1',
    })

    const ok = await dispatchIntegrationInvocation(envelope, {
      hub,
      connectors: await provider.listConnectors(),
      requireKnownTool: true,
    })
    const failed = await dispatchIntegrationInvocation({ ...envelope, action: 'notes.create' }, { hub })

    expect(ok).toMatchObject({ status: 'ok', action: 'notes.search' })
    expect(failed.status).toBe('failed')
  })
})

const notesManifest: IntegrationManifest = {
  id: 'notes-app',
  requirements: [{
    id: 'notes-read',
    connectorId: 'notes',
    mode: 'read',
    reason: 'Read notes.',
    requiredActions: ['notes.search'],
  }],
}

const notesAdapter: ConnectorAdapter = {
  manifest: {
    kind: 'notes',
    displayName: 'Notes',
    description: 'Read and write notes.',
    auth: { kind: 'none' },
    category: 'doc',
    defaultConsistencyModel: 'authoritative',
    capabilities: [
      { name: 'notes.search', class: 'read', description: 'Search notes.', parameters: {} },
      { name: 'notes.create', class: 'mutation', description: 'Create notes.', parameters: {}, cas: 'native-idempotency', externalEffect: false },
    ],
  },
  async executeRead(invocation) {
    return { data: { q: invocation.args.q, items: [] }, fetchedAt: 1 }
  },
  async executeMutation(invocation) {
    return { status: 'committed', data: invocation.args, committedAt: 1, idempotentReplay: false }
  },
  async test() {
    return { ok: true }
  },
}

const refreshingAdapter: ConnectorAdapter = {
  ...notesAdapter,
  async refreshToken() {
    return {
      kind: 'oauth2',
      accessToken: 'new',
      refreshToken: 'refresh',
      expiresAt: Date.parse('2026-05-06T00:00:00.000Z'),
    }
  },
}

// Mirrors the gmail/google in-call refresh shape: an oauth2 connector that
// rotates its access token mid-read (inside executeRead) and reports the new
// envelope via inv.onCredentialsRotated. No `refreshToken` method, so the
// credential resolver hands the stale envelope straight through — the rotation
// happens at the connector boundary, not in the resolver.
const rotatingAdapter: ConnectorAdapter = {
  manifest: {
    kind: 'rotating',
    displayName: 'Rotating',
    description: 'Connector that refreshes its token mid-call.',
    auth: { kind: 'oauth2', authorizationUrl: 'https://x/auth', tokenUrl: 'https://x/token', scopes: [], clientIdEnv: 'X_ID', clientSecretEnv: 'X_SECRET' },
    category: 'other',
    defaultConsistencyModel: 'authoritative',
    capabilities: [
      { name: 'rotating.read', class: 'read', description: 'Read.', parameters: {} },
      { name: 'rotating.write', class: 'mutation', description: 'Write.', parameters: {}, cas: 'none', externalEffect: true },
    ],
  },
  async executeRead(invocation) {
    rotateInvocationCredentials(invocation)
    if (invocation.args.fail) throw new Error('forced read failure')
    return { data: { ok: true }, fetchedAt: 1 }
  },
  async executeMutation(invocation) {
    rotateInvocationCredentials(invocation)
    if (invocation.args.fail) throw new Error('forced mutation failure')
    return {
      status: 'committed',
      data: { ok: true },
      committedAt: 1,
      idempotentReplay: false,
    }
  },
  async test() {
    return { ok: true }
  },
}

function rotateInvocationCredentials(invocation: ConnectorInvocation): void {
  const credentials = invocation.source.credentials
  if (
    credentials.kind === 'oauth2' &&
    (!credentials.expiresAt || credentials.expiresAt <= Date.now())
  ) {
    invocation.onCredentialsRotated?.({
      kind: 'oauth2',
      accessToken: 'rotated',
      refreshToken: 'refresh-2',
      expiresAt: Date.now() + 3_600_000,
    })
  }
}

const webhookAdapter: ConnectorAdapter = {
  ...notesAdapter,
  verifySignature(input) {
    return { valid: input.headers['x-test-signature'] === 'ok' }
  },
  async handleInboundEvent(input) {
    const body = JSON.parse(input.rawBody) as { id: string }
    return {
      events: [{
        eventType: 'note.created',
        providerEventId: body.id,
        payload: { id: body.id },
      }],
    }
  },
}

function activeConnection(id: string, overrides: Partial<IntegrationConnection> = {}): IntegrationConnection {
  return { ...baseConnection(id), ...overrides }
}

function baseConnection(id: string): IntegrationConnection {
  return {
    id,
    owner,
    providerId: 'first-party',
    connectorId: 'notes',
    status: 'active' as const,
    grantedScopes: [],
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  }
}

function sourceFor(connectionId: string): ResolvedDataSource {
  return {
    id: connectionId,
    projectId: 'project_1',
    publishedAgentId: null,
    kind: 'notes',
    label: 'Notes',
    consistencyModel: 'authoritative',
    scopes: [],
    metadata: { providerId: 'first-party' },
    credentials: { kind: 'none' },
    status: 'active',
  }
}
