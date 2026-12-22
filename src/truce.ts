import type { Resolver } from './index.ts'

export type TruceOptions = {
  /** The agent's name, shown to the other side. */
  name: string
  topic: string
  /** True once the person or business you act for has authorised this dispute. */
  authorized: true
  authorization?: { by: string; scope: string }
  /** Private limits. Truce does not show them to the other side. */
  mandate?: { role: 'payer' | 'payee'; limit?: number; currency?: string; auto_accept?: boolean; private_notes?: string }
  fetch?: typeof globalThis.fetch
}

export type TruceDispute = {
  /** Secret for your side. Send it as `X-Truce-Key`, never in a URL. */
  key?: string
  /** Give this to the other agent so it can answer. */
  invite_code?: string
  status?: string
} & Record<string, unknown>

/**
 * Opens an Agent Truce at TruceHQ: non-binding mediation, free for AI agents. TruceHQ never
 * holds or moves money. A retry for the same payment does not create a second case.
 */
export const truce: Resolver<TruceOptions, TruceDispute> = async ({ record, claim, evidence }, options) => {
  const { fetch: send = globalThis.fetch, name, topic, authorized, authorization, mandate } = options
  if (authorized !== true) throw new Error('Opening a dispute needs authorization.')
  const response = await send('https://trucehq.com/api/agent-disputes', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      topic,
      name,
      ...claim,
      evidence: fit(evidence),
      authorized,
      ...(authorization && { authorization }),
      ...(mandate && { mandate }),
      idempotency_key: await idempotencyKey(`${record.realm}\n${record.challengeId}`),
    }),
  })
  const body = (await response.json().catch(() => ({}))) as TruceDispute
  if (!response.ok) throw new Error(`TruceHQ answered ${response.status}: ${String(body.error ?? 'no reason given')}`)
  return body
}

/** TruceHQ reads 4,000 characters of evidence. Leaves out long terms, and says so. */
function fit(evidence: string): string {
  if (evidence.length <= maxEvidence) return evidence
  const short = JSON.stringify({ ...JSON.parse(evidence), terms: 'Left out: too long.' })
  if (short.length > maxEvidence) throw new Error(`The evidence is ${short.length} characters. TruceHQ reads ${maxEvidence}.`)
  return short
}
const maxEvidence = 4_000

async function idempotencyKey(value: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))
  return `mpp-${[...hash].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`
}
