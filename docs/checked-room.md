# Checked room integration notes

A checked room ties one gateway process to one Teams group chat with a pinned list of
people and apps. The gateway reads the current audience before it accepts a question,
before each forwarding attempt to Orka and before each reply attempt to Teams.

This is a library integration for local preview. The `serve` and `serve-registry`
commands have no setting for it, so you supply a small TypeScript host. These notes
cover the host contract, the Graph reads and the tests. They contain no deployment steps.

## Scope

| Item | Supported |
| --- | --- |
| Conversation | One group chat with an ID of the form `19:<id>@thread.v2` |
| People | 1 to 100 Entra users with accounts in the configured tenant |
| Apps | 1 to 100 installed Teams apps, including this gateway's own app |
| Runtime | `startIngressRuntime` with one Orka target and outbound delivery enabled |
| Storage | The existing SQLite, Table V2 and Table V3 backends |

Personal chats, channels, meeting chats and any other group are refused. So are invokes,
which covers card actions and sign-in exchanges. The registry runtime, delegated grants
and meeting drafts cannot be combined with a checked room.

The group has no Teams thread. The gateway sends its conversation ID to Orka as both
`contextId` and `threadId`, so a Binding with `session.mode: thread` gives the whole group
one shared history.

## Host wiring

Use the existing single-target runtime configuration with an enabled outbound listener.
Supply a dedicated Graph identity through the host. The identity must be independent
of the bot and storage identities. This host uses the same runtime and stores as the
rest of the adapter.

```ts
import { startCheckedHost } from './checked-host.js';

const runtime = await startCheckedHost(config, {
  conversationId, userIds, appIds, identity,
}, {}, signal);
```

The host creates a bounded Graph reader, connects it to the room checks and passes
the resulting room to the receiver and dispatcher. It closes the reader and its
identity on shutdown. The receiver and dispatcher share the pinned lists.
The returned `IngressRuntime` has `port`, `outboundPort`, `done` and `stop()`. Await `done`
to observe a runtime failure. Aborting the signal or calling `stop()` drains current work.

### Rules for the wiring

- Take `tenantId` from the parsed scope, as above. The runtime compares it with the room
  exactly, including letter case.
- Set `OUTBOUND_ENABLED=true`. Leave `MEETING_DRAFTS_ENABLED` unset or `false`.
- Omit the `checkedRoom` property when it is unused. An explicit `undefined` is a
  configuration error.
- Pass the object returned by `createCheckedRoom`. Copies, proxies and handwritten objects
  are refused. Load the room and runtime from the same build, because a room created by a
  second copy of the module is not recognized.
- When the audience changes, retire the old route. Use fresh room history, a new Gateway
  and Binding, and separate credentials, endpoint and stores for the new roster.

Invalid wiring throws `ConfigurationError` before a store opens. Startup does not call
Graph, so a bad permission or wrong pinned ID first appears when someone sends a question.

### Rules for `getJson`

- Send one GET to the exact URL supplied. Do not follow redirects or continuation links.
- Return freshly parsed JSON on every call. A response object seen before is refused, and a
  cached body would defeat the check.
- Keep the default OData metadata in the response. The reader needs `@odata.context` on each
  response and `@odata.type` on each member.
- Reject any status other than 200. Bound the response size and time. The host limits each response to 256 KiB.
- Honor `signal` and always settle. Work that ignores cancellation keeps occupying one of the
  32 audience reads allowed at a time.
- Keep tokens, URLs and bodies out of logs. The URL contains the conversation ID.

## Graph access

Each audience read makes three concurrent requests under
`https://graph.microsoft.com/v1.0/chats/{conversationId}`.

| Graph read | Accepted result |
| --- | --- |
| [Chat](https://learn.microsoft.com/en-us/graph/api/chat-get?view=graph-rest-1.0) | The pinned ID and tenant, `chatType` of `group` and no meeting information |
| [Members](https://learn.microsoft.com/en-us/graph/api/chat-list-members?view=graph-rest-1.0) | One complete page of tenant users |
| [Installed apps](https://learn.microsoft.com/en-us/graph/api/chat-list-installedapps?view=graph-rest-1.0) with `$expand=teamsApp` | One complete page of installed apps |

A deployment owner must confirm the permissions and consent for all three reads against
the target tenant. The preview requests no new permissions and has no live tenant test.

The host owns token acquisition, caching and renewal. Use a token issued for Microsoft
Graph. The bot token used for replies has a different audience and cannot be reused. A
delegated token also depends on its user remaining able to read the chat.

`createGraphIdentity` in `src/auth/graph-identity.ts` can supply a managed identity token
inside Azure Container Apps. It needs that platform's identity endpoint and does not work
on an ordinary workstation. `createGraphMembershipClient` performs only group membership
lookups and does not implement `GetGraphJson`.

### Pinned IDs

- `userIds` holds Entra object IDs. Letter case does not matter.
- `appIds` holds the `teamsApp.id` values returned by the installed apps request. Letter case
  matters. An organization app's value can differ from its manifest ID and bot client ID.
- List every member and every installed app. An extra or missing entry on either side fails
  the comparison.

Review the lists with the people in the chat before use. Copying whatever Graph returns
into the pinned lists approves whoever is present at that moment.

## Provider prerequisites

**Teams.** Install the bot in the group chat and have senders mention it. The authenticated
activity must match the configured recipient, service URL and tenant. The sender must carry
an Entra object ID. A process listening only on loopback receives no Teams traffic.

**Gateway.** Initialize the ingress and delivery stores first and keep them across restarts.
The delivery store holds the receipts that prevent a second send. Run a separate instance
for each checked room, with its own Orka Gateway, endpoint and bearer tokens.

**Orka.** The controller must support checked replies. The Gateway needs
`spec.replyGate: Checked`. List `threads` and `verifiedAudience` among its class
capabilities so an unsuitable adapter is refused. The Binding needs these values.

| Field | Value |
| --- | --- |
| `match.accountId` | The tenant ID as written in the gateway configuration |
| `match.contextId` | The group conversation ID |
| `senderPolicy` | An allowlist of Entra object IDs in the letter case Teams sends |
| `session.mode` | `thread`, `thread-sender` or `ephemeral` |

The unchecked shared-room setup uses `senderPolicy.mode: all`. A checked Gateway refuses it.
Bind an ordinary Agent. Orka refuses one reserved for a Teammate, whose private inbox stays
outside Gateways.

Everyone in `userIds` passes the gateway's sender check. Use the Binding allowlist to let
some members read the room without asking questions. See
`docs/development/checked-gateway-chat.md` in the Orka repository for the controller side.

## What each decision does

`CheckedRoom.check` returns `allow`, `deny` or `retry`. A complete reading that differs from
the pinned lists gives `deny`. A reading that fails or cannot be proved complete gives
`retry`.

| Stage | `allow` | `deny` | `retry` |
| --- | --- | --- | --- |
| Teams message arrives | Stored once, HTTP 200 | HTTP 403, nothing stored | HTTP 503, nothing stored |
| Forward to Orka | Posted | Blocked permanently | Tried again with backoff |
| Reply to Teams | Sent | `nonRetryableError`, recorded permanently | `retryableError`, nothing sent |

Restoring the original membership does not revive blocked work. Ask the question again.

An observed guest, another tenant, a changed roster or a second page causes a
permanent refusal. The sender must ask again after the problem is fixed. An unavailable
reader cannot authorize a send. An approval to forward is single-use and expires after
two seconds. A checked request refused by Orka with HTTP 403 is quarantined.

A message that does not mention the bot is ignored without a Graph read. A question with one
final reply and no retries costs nine Graph requests.

## Replies

- Orka must send `metadata.orkaReplyGate` with the value `checked-v1`. Other deliveries are
  refused before they reach the journal.
- The reply must have the group ID in `contextId` and `threadId`, plus the saved reply target.
- Text is posted as a plain message of at most 3,000 UTF-8 bytes. Empty text and hidden or
  control characters are refused. Newline, tab, zero-width joiner and zero-width non-joiner
  are allowed.
- Interim messages work if `INTERIM_DELIVERY_ENABLED=true`. Each one is checked and sent
  separately. Leave the setting off for a first preview.
- A confirmed receipt can be replayed without another audience check or send.
- An uncertain send is never repeated. Any Teams response other than a valid 200 or 201
  receipt counts as uncertain, including throttling, so a reply can be lost.

The authenticated `/v1/capabilities` response reports `verifiedAudience: true` in this mode.
It means the check is wired in. It says nothing about whether Graph access works.

## Limits

- An audience read has 4 seconds, including token acquisition. All three requests must
  finish in that time. The three requests share a single pending token acquisition per
  check. A later check acquires its own token. Up to 32 checks can run at once.
- A deadline or shutdown signals cancellation to the identity. The supplied managed
  identity drains outstanding token requests under its own five-second timeout.
  A late token cannot start a Graph read. Shutdown waits for that work to settle.
- An approval for a reply lasts 2 seconds. If the bot token takes longer, the attempt returns
  `retryableError` and the next attempt checks again.
- Someone can join between the check and the send. The gateway cannot recall a message or
  hide earlier messages from a new member.
- The check depends on Graph being current and complete. Its app list covers installed apps
  only. Administrators, exports and compliance tools remain outside the check.
- The reply contains no mention entities. The gateway does not control link previews.
- Secret detection happens in Orka. The gateway checks the marker, route, size and characters.

## Testing

Tests use synthetic IDs, local listeners and temporary stores. They need Node 24, installed
dependencies and OpenSSL for test certificates. They use no live credentials.

Run the focused tests from the gateway repository root.

```bash
node --import tsx --test \
  test/checked-room.test.ts \
  test/graph-room-audience.test.ts \
  test/checked-ingress.test.ts \
  test/checked-dispatch.test.ts
npm run typecheck
```

| Test file | Covers |
| --- | --- |
| `checked-room.test.ts` | Exact comparison, deadlines, cancellation, read capacity and configuration |
| `graph-room-audience.test.ts` | Fixed URLs, partial or changed Graph replies, guests, foreign tenants and host failures |
| `checked-ingress.test.ts` | Intake, forwarding, runtime wiring, receipt replay and refused combinations |
| `checked-dispatch.test.ts` | Reply marker, route, text limits, repeated checks, uncertain sends and capability reporting |

Run `npm run check` before relying on a change. Test your own `getJson` separately for
redirects, non-200 responses, oversized bodies, cancellation and fresh results. The supplied
tests replace it with a stub, so they establish nothing about tenant consent, Graph response
timing or a live Teams conversation.
