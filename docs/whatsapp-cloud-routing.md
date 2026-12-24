# WhatsApp sending IDs

Every WhatsApp call uses `META_GRAPH_VERSION`, set once in
`src/connectors/adapters/whatsapp-cloud.ts` and exported from `/webhooks`.
Its `messages.send`, `media.send`, `template.send`, `messages.reply`, and
`messages.react` actions require `phoneNumberId`, the Meta ID of the sender's
registered phone number. A WhatsApp Business Account ID (`businessAccountId`)
identifies the account, not its sending number. Requests supplying that old
field are rejected before any network call; do not rename a WABA ID as a
phone number ID.

The connection test reads `/me?fields=id` to check token access. It does not
prove that a specific sender is registered or that a message will deliver.

The separate OAuth `whatsapp-business` adapter already takes its sender from
connection metadata `phoneNumberId`, with `wabaId` for account-level template
operations. An OAuth reply must match that saved sender. Both providers expose owned-number
inventory and signed incoming message normalization for Hub Lines.

API contract: [Meta's WhatsApp Cloud API messages](https://www.postman.com/meta/whatsapp-business-platform/folder/13382743-ba8d099d-007e-4b52-b9f2-3cf3c60e4fbc).

Incoming webhooks must be bound to the exact WABA and phone number ID. The app
secret authenticates the raw body; it does not authorize another account using
the same Meta app. Status callbacks are not agent commands. Text is bounded to
4096 characters; media descriptors require explicit handling by the consumer.

Meta does not expose an idempotency key for message sends. API-key and OAuth
replies declare `cas: none`; consumers must retain an attempted effect before
calling Meta and must not repeat an ambiguous send automatically.

## Numbers

A recipient is sent to Meta with its plus, for example `+12025550118`. Without
it Meta adds the sender's own country code, which can reach another person.
Every send accepts the number with or without the plus and refuses anything
else before the request.

## Text and templates

`buildMetaWhatsappSend` plans a message that starts from us and quotes nothing.
`buildMessagingReply` answers one message and quotes it. Templates take
`components`, Meta's own array. `callbackData` comes back on delivery statuses
as `biz_opaque_callback_data`, so a send whose answer was lost can be matched.

`numbers.get` and `templates.list` read the number's name status and each
template's status and category. Check the category as well as the status before a
send: Meta can move an approved template to `MARKETING`.

## Incoming types

`normalizeConversationEvent(value, { whatsappContent: true })` reads files,
captions, voice notes, taps, reactions, locations and contact cards into
`event.content`, and puts the quoted message ID in `parentEventIds`. A type
nobody can read becomes `unreadable`, so the person still gets an answer.
Without the option only text and files are read.

`downloadMetaMedia` fetches one file and checks its size and SHA-256.

## Refusals

A refused call throws a typed error with the HTTP `status` and Meta's
`body.error.code`. `metaFailure` turns those into a reason and says whether the
message did not go, can be tried again, or may have gone. Its codes and the file
hosts in `downloadMetaMedia` come from memory of Meta's documentation and were
not checked against it.
