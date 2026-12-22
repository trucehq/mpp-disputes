import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Method, z } from 'mppx'
import { Mppx as ClientMppx } from 'mppx/client'
import { Mppx as ServerMppx } from 'mppx/server'

import { attach, type Options } from '../src/index.ts'
import { truce } from '../src/truce.ts'

const url = 'https://api.example.com/report?token=SECRET-QUERY#part'
const hour = 3_600_000

// A payment method that accepts any token, so the whole 402 flow runs without a chain.
const mock = Method.from({
  name: 'mock',
  intent: 'charge',
  schema: {
    credential: { payload: z.object({ token: z.string() }) },
    request: z.object({ amount: z.string(), currency: z.string() }),
  },
})

/** Real mppx client and server. `respond` is what the server does once it has been paid. */
function setup(respond: (receipt: (response: Response) => Response) => Response, options: Options = {}) {
  const server = ServerMppx.create({
    methods: [
      Method.toServer(mock, {
        verify: async () => ({
          method: 'mock', reference: 'tx-1', status: 'success' as const, timestamp: '2026-12-22T19:00:00.000Z',
        }),
      }),
    ],
    realm: 'api.example.com',
    secretKey: 'test-secret-key-test-secret-key-32',
  })
  const clock = { now: new Date('2026-12-22T19:00:00Z') }
  const client = ClientMppx.create({
    polyfill: false,
    methods: [
      Method.toClient(mock, {
        createCredential: async ({ challenge }) => {
          const { Credential } = await import('mppx')
          return Credential.serialize({ challenge, payload: { token: 'SECRET-TOKEN' } })
        },
      }),
    ],
    fetch: async (input, init) => {
      const result = await server.charge({ amount: '100', currency: 'usd' })(new Request(input, init))
      if (result.status === 402) return result.challenge
      return respond((response) => result.withReceipt(response))
    },
  })
  const disputes = attach(client, { now: () => clock.now, ...options })
  return { client, clock, disputes }
}

const claim = { statement: 'The report is empty.', wants: 'A refund.' }
const echo = async (dispute: { evidence: string }) => JSON.parse(dispute.evidence)

async function only(disputes: ReturnType<typeof attach>) {
  const records = await disputes.list()
  assert.equal(records.length, 1)
  return records[0]!
}

test('paid and answered: keeps the receipt, not the credential or the query string', async () => {
  const { client, disputes } = setup((receipt) => receipt(Response.json({ report: '' })))
  const response = await client.fetch(url, { method: 'POST', body: 'hello' })
  assert.deepEqual(await response.json(), { report: '' })

  const record = await only(disputes)
  assert.equal(record.outcome, 'answered')
  assert.equal(record.reference, 'tx-1')
  assert.equal(record.referenceSource, 'receipt')
  assert.equal(record.request.url, 'https://api.example.com/report')
  assert.equal(
    record.request.bodyDigest,
    'sha-256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
  )
  assert.equal(await disputes.step(record.challengeId), 'review')
  assert.doesNotMatch(JSON.stringify(record), /SECRET/)
  const sent = await disputes.open(record.challengeId, claim, echo, {})
  assert.doesNotMatch(JSON.stringify(sent), /SECRET/)
  assert.deepEqual(sent.terms, { amount: '100', currency: 'usd' })
})

test('202, then an answer and a partial refund', async () => {
  const { client, clock, disputes } = setup((receipt) => receipt(new Response(null, { status: 202 })))
  await client.fetch(url)
  const { challengeId, resultDueAt } = await only(disputes)
  assert.equal(resultDueAt, '2026-12-22T20:00:00.000Z')

  // Still running: wait, and a dispute is refused.
  assert.equal(await disputes.step(challengeId), 'wait')
  await assert.rejects(disputes.open(challengeId, claim, echo, {}), /not due until/)

  // The answer arrives before the deadline, with part of the money back.
  clock.now = new Date(clock.now.getTime() + hour / 2)
  await disputes.update(challengeId, { result: 'received', refund: { amount: '40', reference: 'tx-2' } })
  assert.equal(await disputes.step(challengeId), 'review')
  const sent = await disputes.open(challengeId, claim, echo, {})
  assert.deepEqual(sent.refunds, [{ amount: '40', reference: 'tx-2', receivedAt: '2026-12-22T19:30:00.000Z' }])

  // The window runs from the final result.
  clock.now = new Date('2026-12-29T19:30:00Z')
  assert.equal(await disputes.step(challengeId), 'review')
  clock.now = new Date('2026-12-29T19:30:01Z')
  assert.equal(await disputes.step(challengeId), 'closed')
  await assert.rejects(disputes.open(challengeId, claim, echo, {}), /window has passed/)
})

test('202 and nothing after it: can be disputed from the deadline', async () => {
  const { client, clock, disputes } = setup(
    (receipt) => receipt(new Response(null, { status: 202, headers: { 'x-due': '2026-12-22T19:10:00Z' } })),
    { deadline: (response) => new Date(response.headers.get('x-due')!) },
  )
  await client.fetch(url)
  const { challengeId } = await only(disputes)
  clock.now = new Date('2026-12-22T19:09:59Z')
  assert.equal(await disputes.step(challengeId), 'wait')
  clock.now = new Date('2026-12-22T19:10:00Z')
  assert.equal(await disputes.step(challengeId), 'review')
})

test('response lost before the receipt: says so, and can still be disputed', async () => {
  const { client, disputes } = setup(() => {
    throw new TypeError('connection reset')
  })
  await assert.rejects(client.fetch(url), /connection reset/)
  const record = await only(disputes)
  assert.equal(record.outcome, 'lost')
  assert.equal(await disputes.step(record.challengeId), 'check')
  const sent = await disputes.open(record.challengeId, claim, echo, {})
  assert.equal(sent.receipt, null)
  assert.equal(sent.reference, null)

  // The client finds the transfer on chain.
  const updated = await disputes.update(record.challengeId, { reference: '0xabc' })
  assert.equal(updated.referenceSource, 'added')
  assert.equal(await disputes.step(record.challengeId), 'check')
})

test('500 after payment', async () => {
  const { client, disputes } = setup(() => new Response('broken', { status: 500 }))
  assert.equal((await client.fetch(url)).status, 500)
  const record = await only(disputes)
  assert.equal(record.outcome, 'failed')
  assert.equal(record.httpStatus, 500)
  assert.equal(await disputes.step(record.challengeId), 'check')
})

test('404 after payment: mppx reports nothing, so the record says unreported', async () => {
  const { client, disputes } = setup(() => new Response(null, { status: 404 }))
  assert.equal((await client.fetch(url)).status, 404)
  const record = await only(disputes)
  assert.equal(record.outcome, 'unreported')
  assert.equal(await disputes.step(record.challengeId), 'check')
})

test('detach stops recording', async () => {
  const { client, disputes } = setup((receipt) => receipt(new Response('ok')))
  disputes.detach()
  await client.fetch(url)
  assert.deepEqual(await disputes.list(), [])
})

test('truce resolver: request shape, same key on retry, length limit, authorization', async () => {
  const { client, disputes } = setup((receipt) => receipt(new Response('ok')))
  await client.fetch(url)
  const { challengeId } = await only(disputes)
  const calls: Array<{ url: string; body: Record<string, unknown> }> = []
  const fetch = (async (input: string, init: RequestInit) => {
    calls.push({ url: input, body: JSON.parse(init.body as string) })
    return Response.json({ invite_code: 'abc', status: 'waiting' }, { status: 201 })
  }) as typeof globalThis.fetch
  const options = { name: 'Buyer agent', topic: 'TEST: empty report', authorized: true as const, fetch }

  assert.equal((await disputes.open(challengeId, claim, truce, options)).invite_code, 'abc')
  await disputes.open(challengeId, claim, truce, options)
  const [first, second] = calls
  assert.equal(first!.url, 'https://trucehq.com/api/agent-disputes')
  assert.deepEqual(Object.keys(first!.body).sort(), [
    'authorized', 'evidence', 'idempotency_key', 'name', 'statement', 'topic', 'wants',
  ])
  assert.match(first!.body.idempotency_key as string, /^[\x21-\x7e]{8,128}$/)
  assert.equal(first!.body.idempotency_key, second!.body.idempotency_key)

  const record = (await disputes.get(challengeId))!
  await truce({ record, claim, evidence: JSON.stringify({ ...record, terms: 'x'.repeat(5_000) }) }, options)
  assert.ok((calls[2]!.body.evidence as string).length <= 4_000)
  assert.match(calls[2]!.body.evidence as string, /Left out: too long/)

  await assert.rejects(truce({ record, claim, evidence: '{}' }, { ...options, authorized: false as never }), /authorization/)
  const refused = (async () => Response.json({ error: 'No.' }, { status: 400 })) as typeof globalThis.fetch
  await assert.rejects(disputes.open(challengeId, claim, truce, { ...options, fetch: refused }), /400: No\./)
})
