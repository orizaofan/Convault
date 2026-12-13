# IM integration architecture

```
provider webhook ──► MessagingAdapter.verify_webhook / challenge_response
                     MessagingAdapter.parse_webhook ──► [InboundEvent …]  (normalized, provider-neutral)
                                                          │
                                   IngestionService.ingest(event)
                                     1. idempotency row  inbound_events(provider, connection_id, dedupe_key)  UNIQUE
                                     2. chat binding     chat_bindings(connection_id, external_chat_id) → conversation
                                     3. attachments      adapter.fetch_attachment(ref) → bytes → same blob pipeline as web uploads
                                     4. message          conversations.post_message(… provenance …)   (same service as the web UI)
```

The code lives in `backend/app/messaging/`:

| file | content |
|---|---|
| `base.py` | `InboundEvent`, `InboundAttachmentRef`, `SenderInfo`, `AdapterCapabilities`, `ConnectionContext`, `MessagingAdapter` |
| `ingest.py` | idempotent ingestion, binding resolution, provenance |
| `mock.py` | **working** mock adapter (signed JSON webhook, inline base64 attachments, in-memory outbox) |
| `telegram.py` | **working** Telegram Bot API adapter (secret-token webhook & polling, streamed media download, chat allowlist, custom Bot API URL) |
| `feishu.py` | **working** Feishu / Lark adapter (`im.message.receive_v1` schema 2.0, `X-Lark-Signature` verification, optional AES-256-CBC `Encrypt Key` decryption, `url_verification` challenge, `tenant_access_token` media fetch, and optional outbound card notifications) |
| `whatsapp.py` | entry point, **unimplemented**: GET hub.challenge and `X-Hub-Signature-256` verification only |

In addition to provider-webhook adapters in `app/messaging/`, per-conversation external message sinks (`cvk_<tenant_key>_…`, `services/conversation_ingest.py`) support cursor-checkpointed batch push ingestion (e.g., WeCom `GetChatData` archivers or Kafka consumers) strictly fenced to a single conversation.

The web route `POST|GET /api/im/webhooks/{connection_id}` only serves adapters
whose `implementation_status == "working"`. Others return 501. Connections
cannot be created for non-working providers, so the UI never shows fake
"connected" states.

## Contract

- **Identity**: `provider` plus `connection_id` (an internal `im_connections` row whose
  `external_account_id` is the bot/app/phone-number id). `external_chat_id` and
  `external_message_id` are **strings**. Never assume they are numeric.
- **Events**: `event_type` is `message.created | message.edited | message.deleted | other`.
  V1 applies `message.created`. Edits and deletions are recorded in
  `inbound_events` as `ignored`, not applied.
- **Idempotency**: the `dedupe_key` is `msg:<chat>:<message>:<type>`, or `evt:<event_id>` when
  there is no message id. Duplicate deliveries of a processed event are no-ops. A
  failed attempt leaves the row `failed` (attempt count and error recorded), removes
  the bytes stored during that attempt, and returns HTTP 500 so the provider
  redelivers. Redelivery retries.
  A second guard is the unique index on `messages(provider, connection_id, external_chat_id, external_message_id)`.
- **Ordering**: messages append in ingestion order. `original_event_at` keeps the
  provider timestamp, and `created_at` is the ingestion time. Both appear in exports.
- **Binding**: unbound chats auto-create a conversation (`auto_create_conversations`) or are
  ignored. Explicit binding uses `POST /api/im/connections/{id}/bindings`.
- **Attachments**: `fetch_attachment` must return the bytes. Short-lived provider URLs
  (WhatsApp media URLs, Telegram file paths) are fetched immediately and never stored
  as the attachment. Provenance (`provider_file_id`, kind, reported size) is stored on the attachment.
- **Secrets**: the connection config stores env-var *names* (`secret_env`); values are read at runtime.
- **Outbound**: `send_notification(..., enabled=settings.outbound_messaging_enabled)` raises
  `OutboundDisabled` unless `OUTBOUND_MESSAGING_ENABLED=true` (default false). The mock
  only appends to an in-memory list. Tests assert that no network connection is made.

## Mock adapter (local)

```bash
export MOCK_IM_WEBHOOK_SECRET=$(openssl rand -hex 16)      # must be in the app's environment too
docker compose exec app python -m app.cli create-mock-connection --account demo-bot
# -> {"id": "imc_…", "webhook_path": "/api/im/webhooks/imc_…"}

body='{"event_id":"e1","chat":{"id":"chat-1","title":"项目群"},"message":{"id":"m1","date":"2026-10-29T10:00:00Z","text":"你好","from":{"id":"u1","name":"张三"},"attachments":[{"file_id":"f1","name":"a.txt","mime":"text/plain","content_b64":"aGVsbG8="}]}}'
sig="sha256=$(printf %s "$body" | openssl dgst -sha256 -hmac "$MOCK_IM_WEBHOOK_SECRET" -hex | cut -d' ' -f2)"
curl -X POST "$PUBLIC_BASE_URL/api/im/webhooks/imc_…" -H "X-Mock-Signature: $sig" -d "$body"
# or without HTTP:  python -m app.cli ingest-mock --connection imc_… events.json
```

## Telegram Bot API (live)

1. Create a bot with `@BotFather` and put `TELEGRAM_BOT_TOKEN` (and `TELEGRAM_WEBHOOK_SECRET` for webhook mode) in `.env`.
2. In **Settings → IM**, add a Telegram connection referencing those environment variable names (raw tokens are rejected and never written to PostgreSQL).
3. Choose **Webhook** mode (requires `https://` `PUBLIC_BASE_URL`) and click **Register Webhook**, or choose **Polling** mode (`getUpdates` in the background worker) when the instance has no public HTTPS URL.
4. Optionally restrict `allowed_chat_ids` so only your own private chat or selected groups are ingested. Cloud Bot API downloads up to 20 MB per file; set `api_base_url` to a self-hosted Bot API Server for larger files.

## Remaining work per platform (not implemented)

**WhatsApp Business Platform (Cloud API)**: Business accounts only. Implement parsing of
`entry[].changes[].value.messages[]` (ids are `wamid.…` strings; types are text, image,
document, audio, video, sticker); media retrieval (`GET /{media-id}` → short-lived URL → `GET`
with the access token); and status callbacks. Outbound outside the 24-hour customer-service
window requires approved templates.

**Feishu / Lark (implemented)**: supports `open.feishu.cn` and `open.larksuite.com`, signature verification, optional AES-256-CBC decryption (`Encrypt Key`), `im.message.receive_v1` schema 2.0 message + file/image/media ingestion, and opt-in collaboration notifications. Group messages reach the bot only when it is @-mentioned unless the app holds the "read all group messages" permission.

Use each platform's official API. Run live tests only with dedicated test
bots or apps, and never send real outbound messages from tests.
