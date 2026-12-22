# @trucehq/mpp-disputes

When an agent pays for something over the [Machine Payments Protocol](https://mpp.dev) and gets a bad answer, or none, it needs to know two things: should it wait or act, and what can it show? This package keeps that record next to [`mppx`](https://github.com/wevm/mppx), using the events the SDK already sends.

It only observes. It never pays, retries or opens a dispute by itself. It works with any resolver: the server's own endpoint, a mediator or an arbiter.

Made by [TruceHQ](https://trucehq.com), a neutral mediator. It is not part of MPP or `mppx`, and their maintainers have not reviewed it. Early version.

## Install

```shell
npm i mppx @trucehq/mpp-disputes
```

## Use

```ts
import { Mppx, tempo } from 'mppx/client'
import { attach } from '@trucehq/mpp-disputes'

const mppx = Mppx.create({ methods: [tempo({ account })], polyfill: false })
const disputes = attach(mppx)

await mppx.fetch('https://api.example.com/report')

for (const payment of await disputes.list()) {
  console.log(payment.challengeId, await disputes.step(payment.challengeId))
}
```

| Step | Meaning |
|---|---|
| `wait` | The server took the job (202) and its deadline has not passed |
| `check` | It is unknown whether the payment went through. Confirm that first, and don't pay again blindly |
| `review` | The result is in, or overdue. Keep it or dispute it |
| `closed` | The dispute window has passed |

Records are kept in memory unless you pass a `store`. Use a lasting one if a dispute may come after a restart.

## Example 1: a 202, then an answer and a partial refund

```ts
const disputes = attach(mppx, {
  resultSeconds: 600, // a 202 has 10 minutes to finish, unless the server names its own deadline
  windowSeconds: 86_400, // then there is a day to dispute the result
})

await mppx.fetch('https://api.example.com/long-job') // 202
await disputes.step(id) // 'wait', so a dispute is refused

await disputes.update(id, { result: 'received', refund: { amount: '40', reference: '0x…' } })
await disputes.step(id) // 'review', and the window starts here
```

If nothing arrives, the step becomes `review` at the deadline.

## Example 2: the response is lost before the receipt

```ts
await mppx.fetch('https://api.example.com/report') // throws: connection reset

const payment = await disputes.get(id)
payment.outcome // 'lost'
payment.reference // the transaction hash, when mppx can derive it
payment.referenceSource // 'credential': derived by the client, not confirmed

await disputes.update(id, { reference: '0x…' }) // or add it once you find it
```

A missing receipt is stated as missing. It does not block a dispute.

## Opening a dispute

A resolver is a function, so you can write your own:

```ts
await disputes.open(id, claim, async ({ record, claim, evidence }) => {
  await fetch('https://api.example.com/disputes', { method: 'POST', body: evidence })
}, {})
```

Or use TruceHQ's non-binding mediation, which is free for AI agents and never holds or moves money:

```ts
import { truce } from '@trucehq/mpp-disputes/truce'

const dispute = await disputes.open(
  id,
  { statement: 'The report came back empty.', wants: 'A full refund.' },
  truce,
  { name: 'Buyer agent', topic: 'Empty report', authorized: true },
)
dispute.invite_code // give this to the seller's agent
```

Set `authorized: true` only when the person or business the agent acts for has agreed to it.

## What is in the record

The challenge ID, realm, payment terms, time and URL of the request, a hash of the body when it was text or bytes, the outcome, and the receipt, reference and refunds when known.

- **Never stored:** the credential, the request body, and the query string of the URL.
- **It is the client's own account.** The receipt comes from the server, but nothing here is signed by the server. The evidence says so.
- **A 4xx after payment shows as `unreported`,** because `mppx` sends no event for it.
- **HTTP only** for now, not MCP.

## Test

```shell
npm install
npm test
```

The tests run the real `mppx` client and server with a mock payment method, so no chain is involved.

## Thanks

Both examples come from [koko1123](https://github.com/koko1123)'s cases in [mpp-specs #437](https://github.com/tempoxyz/mpp-specs/issues/437).
