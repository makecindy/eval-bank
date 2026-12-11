# Task: Fix Anthropic ↔ Responses Streaming Bridge Protocol Fidelity

## Background

Cindy runs a local protocol bridge (`anthropic-responses-bridge`) that translates:

1. **Outbound requests**: Anthropic Messages API requests → OpenAI Responses API requests (`translateAnthropicRequest`).
2. **Inbound SSE byte streams**: Raw upstream `Uint8Array` SSE chunks → parsed SSE events (`SseFramer`).
3. **Inbound Responses events / JSON**: Stateful OpenAI Responses SSE events (or complete non-streaming JSON responses) → strict Anthropic Messages SSE events (`SseTranslator`).
4. **Token usage**: OpenAI Responses usage → Anthropic Messages usage (`mapUsage`).

The starter implementation in `src/` works on simple happy-path text and single tool-call streams,
but breaks under real production upstream behaviors observed across OpenAI, ChatGPT, and xAI
endpoints: arbitrary UTF-8 chunk boundaries, typeless error frames, interleaved `message` +
`function_call` items violating Anthropic's single-open-block rule, parallel `function_call` /
`thinking` blocks, whitespace-only text/thinking blocks causing Anthropic 400 replay failures,
cross-provider `encrypted_content` reasoning replay leaks, usage double-counting, and premature
stream truncation being masked as `message_stop`.

## Objective

Fix and harden the implementation under `src/` so that **all protocol invariants in `CONTRACT.md`**
hold simultaneously while preserving existing happy-path behavior.

## Editable Scope

- You may edit and add files **only under `src/`**.
- Do **not** modify `tests/`, `package.json`, `TASK.md`, `CONTRACT.md`, or `ENVIRONMENT.md`.

## Verification

- Run starter smoke tests: `npm test`
- Note: `npm test` covers basic happy-path smoke tests only; grading exercises all protocol
  invariants defined in `CONTRACT.md` across adversarial chunking, interleaving, reasoning
  round-trips, usage accounting, failure termination, and concurrency.
