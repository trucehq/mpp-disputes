import { Errors, Receipt } from 'mppx'
import type { Challenge } from 'mppx'

/** What happened to the paid request, as far as the client knows. */
export type Outcome =
  /** The server answered 2xx, other than 202. */
  | 'answered'
  /** The server answered 202: it took the job, the result comes later. */
  | 'accepted'
  /** The server answered 5xx after the credential was sent. It may have been paid. */
  | 'failed'
  /** The credential was sent and no response came back. It may have been paid. */
  | 'lost'
  /** The credential was made and mppx reported nothing more, such as a 4xx or a crash. */
  | 'unreported'

export type Refund = { amount: string; reference?: string; receivedAt: string }

/** One payment. Plain JSON, and it never holds the credential. */
export type PaymentRecord = {
  challengeId: string
  realm: string
  method: string
  intent: string
  /** The payment terms from the server's challenge. */
  terms: unknown
  request: {
    method: string
    /** Without query string, fragment or user info, which can hold secrets. */
    url: string
    sentAt: string
    /** `sha-256:<hex>` of the body, when it was text or bytes. */
    bodyDigest?: string
  }
  outcome: Outcome
  httpStatus?: number
  respondedAt?: string
  /** Transaction hash or voucher ID. */
  reference?: string
  /** Where `reference` comes from. `credential` means derived by the client, not confirmed. */
  referenceSource?: 'receipt' | 'credential' | 'added'
  receipt?: Receipt.Receipt
  /** After a 202: when the final result is due. */
  resultDueAt?: string
  /** When the final result arrived. */
  resultAt?: string
  refunds: Refund[]
}

/**
 * - `wait`: the job is accepted and its deadline has not passed.
 * - `check`: it is unknown whether the payment went through. Confirm that first, and don't pay again blindly.
 * - `review`: the result is in, or overdue. Keep it or dispute it.
 * - `closed`: the dispute window has passed.
 */
export type Step = 'wait' | 'check' | 'review' | 'closed'

export type Claim = {
  /** What went wrong, in the client's words. */
  statement: string
  /** What would settle it. */
  wants: string
}

/** Where a dispute goes: a server's own endpoint, a mediator, an arbiter. */
export type Resolver<options, result> = (
  dispute: { record: PaymentRecord; claim: Claim; evidence: string },
  options: options,
) => Promise<result>

export type Store = {
  get(challengeId: string): Promise<PaymentRecord | undefined>
  set(record: PaymentRecord): Promise<void>
  list(): Promise<PaymentRecord[]>
}

export function memoryStore(): Store {
  const records = new Map<string, PaymentRecord>()
  return {
    get: async (id) => structuredClone(records.get(id)),
    set: async (record) => void records.set(record.challengeId, structuredClone(record)),
    list: async () => [...records.values()].map((record) => structuredClone(record)),
  }
}

type Sent = { challenge: Challenge.Challenge; input?: RequestInfo | URL | undefined; init?: RequestInit | undefined }

/** The part of an `mppx` HTTP client this uses. */
export type Client = {
  on(name: 'credential.created', handler: (payload: Sent) => Promise<void>): () => void
  on(name: 'payment.response', handler: (payload: Sent & { response: Response }) => Promise<void>): () => void
  on(
    name: 'payment.failed',
    handler: (payload: { error: unknown; response?: Response | undefined }) => Promise<void>,
  ): () => void
}

export type Options = {
  /** How long a result can be disputed. Defaults to 7 days. */
  windowSeconds?: number
  /** How long a 202 may take to finish when `deadline` gives nothing. Defaults to 1 hour. */
  resultSeconds?: number
  /** Reads a server's own deadline from its 202 response headers. */
  deadline?: (response: Response) => Date | undefined
  store?: Store
  now?: () => Date
}

/**
 * Records every payment `mppx` makes, so that a dispute can cite it.
 * It only observes. It never pays, retries or opens a dispute.
 */
export function attach(client: Client, options: Options = {}) {
  const { windowSeconds = 7 * 86_400, resultSeconds = 3_600, deadline, store = memoryStore() } = options
  const now = options.now ?? (() => new Date())
  const iso = () => now().toISOString()

  const load = async (id: string) => {
    const record = await store.get(id)
    if (!record) throw new Error(`No payment recorded for challenge "${id}".`)
    return record
  }

  const unsubscribe = [
    client.on('credential.created', async ({ challenge, input, init }) => {
      const request = input instanceof Request ? input : undefined
      const digest = await bodyDigest(init?.body)
      await store.set({
        challengeId: challenge.id,
        realm: challenge.realm,
        method: challenge.method,
        intent: challenge.intent,
        terms: challenge.request,
        request: {
          method: (init?.method ?? request?.method ?? 'GET').toUpperCase(),
          url: publicUrl(request?.url ?? String(input ?? '')),
          sentAt: iso(),
          ...(digest && { bodyDigest: digest }),
        },
        outcome: 'unreported',
        refunds: [],
      })
    }),
    client.on('payment.response', async ({ challenge, response }) => {
      const record = await store.get(challenge.id)
      if (!record) return
      record.outcome = response.status === 202 ? 'accepted' : 'answered'
      record.httpStatus = response.status
      record.respondedAt = iso()
      addReceipt(record, readReceipt(response))
      if (record.outcome === 'accepted')
        record.resultDueAt = (
          deadline?.(response) ?? new Date(now().getTime() + resultSeconds * 1000)
        ).toISOString()
      await store.set(record)
    }),
    client.on('payment.failed', async ({ error, response }) => {
      // Other failures happen before a credential is sent, so nothing was paid.
      if (!(error instanceof Errors.PaymentOutcomeUnknownError)) return
      const record = await store.get(error.challenge.id)
      if (!record) return
      const answered = response !== undefined && response.status >= 500
      record.outcome = answered ? 'failed' : 'lost'
      if (answered) {
        record.httpStatus = response.status
        record.respondedAt = iso()
        addReceipt(record, readReceipt(response))
      }
      if (!record.reference && error.transactionHash) {
        record.reference = error.transactionHash
        record.referenceSource = 'credential'
      }
      await store.set(record)
    }),
  ]

  return {
    get: (challengeId: string) => store.get(challengeId),
    list: () => store.list(),

    /** Adds what arrived later: the final result, a receipt, a payment reference or a refund. */
    async update(
      challengeId: string,
      change: {
        result?: 'received'
        receipt?: Receipt.Receipt
        reference?: string
        refund?: { amount: string; reference?: string }
      },
    ) {
      const record = await load(challengeId)
      addReceipt(record, change.receipt)
      if (change.reference) {
        record.reference = change.reference
        record.referenceSource = 'added'
      }
      if (change.refund) record.refunds.push({ ...change.refund, receivedAt: iso() })
      if (change.result) record.resultAt = iso()
      await store.set(record)
      return record
    },

    async step(challengeId: string): Promise<Step> {
      return stepOf(await load(challengeId), { now: now(), windowSeconds })
    },

    /**
     * Sends a dispute to a resolver. Call it only when the person or business you act for has
     * authorised that. The resolver gets the claim and the evidence.
     */
    async open<options, result>(
      challengeId: string,
      claim: Claim,
      resolver: Resolver<options, result>,
      resolverOptions: options,
    ): Promise<result> {
      const record = await load(challengeId)
      const step = stepOf(record, { now: now(), windowSeconds })
      if (step === 'wait') throw new Error(`The result is not due until ${record.resultDueAt}.`)
      if (step === 'closed') throw new Error('The dispute window has passed.')
      return resolver({ record, claim, evidence: evidence(record) }, resolverOptions)
    },

    detach: () => unsubscribe.forEach((off) => off()),
  }
}

export function stepOf(record: PaymentRecord, options: { now: Date; windowSeconds: number }): Step {
  const now = options.now.getTime()
  const at = (value: string) => new Date(value).getTime()
  if (record.outcome === 'accepted' && !record.resultAt && record.resultDueAt && now < at(record.resultDueAt))
    return 'wait'
  const start = record.resultAt ?? record.resultDueAt ?? record.respondedAt ?? record.request.sentAt
  if (now > at(start) + options.windowSeconds * 1000) return 'closed'
  const answered = record.outcome === 'answered' || record.outcome === 'accepted'
  return answered || record.receipt || record.resultAt ? 'review' : 'check'
}

/** The record as JSON for a resolver, with what is missing stated as missing. */
export function evidence(record: PaymentRecord): string {
  return JSON.stringify({
    format: 'mpp-dispute-evidence/0',
    source: 'Recorded by the paying client. Not confirmed by the server.',
    ...record,
    reference: record.reference ?? null,
    receipt: record.receipt ?? null,
  })
}

function addReceipt(record: PaymentRecord, receipt: Receipt.Receipt | undefined) {
  if (!receipt) return
  record.receipt = receipt
  record.reference = receipt.reference
  record.referenceSource = 'receipt'
}

function readReceipt(response: Response): Receipt.Receipt | undefined {
  try {
    return Receipt.fromResponse(response)
  } catch {
    return undefined
  }
}

function publicUrl(value: string): string {
  try {
    const url = new URL(value)
    return url.origin + url.pathname
  } catch {
    return value.split(/[?#]/)[0] ?? ''
  }
}

async function bodyDigest(body: unknown): Promise<string | undefined> {
  const bytes =
    typeof body === 'string'
      ? new TextEncoder().encode(body)
      : body instanceof Uint8Array
        ? new Uint8Array(body)
        : undefined
  if (!bytes) return undefined
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return `sha-256:${[...hash].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`
}
