---
'@dovetail-ts/protocol': minor
'@dovetail-ts/server': minor
'@dovetail-ts/ember': minor
'@dovetail-ts/test-support': minor
---

Streamed AI responses (ADR 0034): the members of a room see the text of a model while the model
writes it, and the user that asked can stop it.

- `@dovetail-ts/protocol` has the `ai-response` resource: `AiResponseResource`, `aiRoom`,
  `isAiResponse`, `isAiFinished` and `mergeAiResponse`.
- `@dovetail-ts/server` has `aiResponses(server)`, with `start`, `stream`, `cancel`, `get` and
  `fetch` (the HTTP endpoint), the `AiStore` interface and `MemoryAiStore`.
- `@dovetail-ts/ember` has `dovetail.aiResponses(owner, rooms)` (`LiveAiResponses`) and
  `<Dovetail::AiResponse>`.
- `@dovetail-ts/test-support` has `AiResponseHarness`.

The `dovetail` gem has `Dovetail::Ai::Responses` and `Dovetail::AiApp`. The `dovetail-rails` gem
has `Dovetail::Rails.ai` and the `/ai` route of `Dovetail::Rails.app`. `dovetail-sync` has
`dovetail_sync.ai` and the `/ai` route of `DovetailASGI`, and `dovetail-django` has
`dovetail_django.ai`.
