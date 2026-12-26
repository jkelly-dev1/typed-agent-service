# typed-agent-service

[![CI](https://github.com/jkelly-dev1/typed-agent-service/actions/workflows/ci.yml/badge.svg)](https://github.com/jkelly-dev1/typed-agent-service/actions/workflows/ci.yml)

A TypeScript AI agent service built as a personal learning project: Fastify 5,
Zod 4 tool schemas, a provider-agnostic tool-use agent loop, SSE streaming, a
typed error boundary, and two small front ends, React and Angular, that render
the same stream. It runs fully offline on a deterministic mock provider by
default and switches to a real model (Anthropic or OpenAI) with two environment
variables.

## What it demonstrates

- Zod schemas as the single source of truth for tools: one schema validates
  every model-supplied tool call at runtime, infers the executor's input type
  at compile time, and generates the JSON Schema the model sees.
- A bounded agent loop: tool requests are validated, executed, and fed back;
  a hard iteration cap stops a model that never finishes.
- Streaming SSE and buffered JSON endpoints over the same typed event
  contract, with client-disconnect and timeout cancellation.
- An RFC 9457 problem+json error boundary with stable machine-readable codes
  that never leaks internals.
- A provider seam (mock / Anthropic / OpenAI) where tests and CI never touch
  the network.
- A React client that consumes the same typed event contract, including its own
  SSE framing because `EventSource` cannot POST, and the two different ways
  this API reports failure.
- An Angular client over the SAME endpoints and the same contract, written
  standalone, signal-based and zoneless, so the contract is proven to be a
  contract rather than a shape one framework happened to fit.

## Claims backed by tests

| Claim | Test |
| --- | --- |
| Schema-invalid tool calls never reach an executor | `tests/tools.test.ts` "never calls the executor with input the schema refuses, an unknown key included" (mutation-checked: run the executor first and it fails) |
| Unknown tools are refused as data, not crashes | `tests/tools.test.ts` "rejects unknown tools" |
| Tool executor failures are captured, the loop survives | `tests/tools.test.ts` "captures executor failures as data, not crashes", `tests/agent-loop.test.ts` "survives a tool that fails and finishes the run" |
| The calculator cannot execute arbitrary code | `tests/tools.test.ts` "refuses code with its own message and runs none of it" (mutation-checked: fall back to `eval` and it fails) |
| The iteration cap terminates a model that never stops | `tests/agent-loop.test.ts` "enforces the iteration cap on a model that never stops requesting tools" (mutation-checked: remove the cap and the test fails) |
| A bad tool call becomes an error result the model sees | `tests/agent-loop.test.ts` "feeds schema-invalid tool input back as an error result and still completes" |
| SSE frames reassemble losslessly into the final answer | `tests/sse.test.ts` "streams the run as typed event frames ending in done" |
| Invalid bodies get a real 400 before the stream starts | `tests/sse.test.ts` "rejects invalid bodies BEFORE the stream starts (real 400, not an error frame)" and "rejects a body that is not JSON, or is empty, BEFORE the stream starts" |
| In-flight stream failures arrive as an error frame | `tests/sse.test.ts` "delivers in-flight failures as an error frame (status already sent)" |
| Validation errors return problem+json with field issues | `tests/routes.test.ts` "rejects an invalid body with problem+json and field-level issues" |
| The message and system length limits count code points | `tests/routes.test.ts` "counts the message and system length limits in code points" |
| Unexpected errors never leak internals | `tests/routes.test.ts` "never leaks internals on unexpected errors" |
| A body that is not JSON, is empty, or is oversized is the client's error, not a 500 | `tests/routes.test.ts` "rejects a body that is not JSON, an empty body, and an oversized body as client errors" (mutation-checked: stop honoring Fastify's own 4xx and it fails) |
| A provider's own error text never reaches the client; the cause goes to the log | `tests/routes.test.ts` "never delivers the provider's own error text to the client, on either route", `tests/agent-loop.test.ts` "reports a provider failure as a code and sends the cause to the log" (mutation-checked: pass the message through and both fail); `tests/routes.test.ts` "carries a provider failure's cause under the request id the client was given" |
| The loop hands the provider its tools and the request's system prompt | `tests/routes.test.ts` "hands the provider the registered tools and the request's system prompt" (mutation-checked: send `tools: []` and it fails, along with every test that expects a tool call) |
| Cancellation reaches the provider, on client disconnect and on the server time limit | `tests/real-http.test.ts` "cancels the run at the provider when the client disconnects mid-stream", "... when the server time limit passes" (mutation-checked: never arm either signal and the matching test fails) |
| A client-supplied request id is bounded before it is echoed or logged | `tests/routes.test.ts` "echoes a well-formed x-request-id and replaces one that is not" |
| The glossary never answers from the object prototype | `tests/tools.test.ts` "glossary does not answer from the object prototype" |
| Unary minus binds looser than power: `-2 ^ 2` is -4 | `tests/tools.test.ts` "gives unary minus lower precedence than power" |
| Runs complete over a real socket, not just inject | `tests/real-http.test.ts` "completes a buffered run without self-aborting" and "streams SSE to completion with a done frame" (regression: a request-close listener aborted every real-HTTP run while inject tests passed) |
| Provider selection needs BOTH name and credential; keys never cross-match | `tests/providers.test.ts` "provider resolution" |
| The conversation model maps correctly to OpenAI roles | `tests/providers.test.ts` "OpenAI wire conversion" |
| Malformed streamed tool arguments hit the Zod boundary, not JSON.parse crashes | `tests/provider-stream.test.ts` "refuses malformed tool arguments and reports them as the model sent them", through each provider's real SDK against a loopback server |
| A provider stream that stops early, or at the time limit, is never reported as `done` | `tests/provider-stream.test.ts` "reports a run stopped by the time limit mid-answer as a timeout, never as done" and "reports a stream that ends early as a provider failure, never as done" (mutation-checked: accept an OpenAI stream with no finish reason, abort check included, and both fail) |
| Claude's thinking blocks return to it unchanged and in place, and reach no client | `tests/provider-stream.test.ts` "returns thinking blocks whole and in their place, and shows them to no client" |
| A refusal or a content filter is `refused`, not an empty answer | `tests/provider-stream.test.ts` "what each stop reason becomes" |
| A client that stops reading pauses the run | `tests/real-http.test.ts` "stops pulling from the provider while the client is not reading" (mutation-checked: ignore the socket's buffer and it fails) |
| A missing Host header and an Expect the service cannot meet are problem+json too | `tests/real-http.test.ts` "answers a missing Host header and an Expect it cannot meet as problem+json" |
| A client that never reads is cut off at the server time limit | `tests/real-http.test.ts` "ends the run and then the connection of a client that never reads, at the time limit" |
| Real environment variables win over file values, and a missing `ENV_FILE` stops startup | `tests/env.test.ts` "fills unset variables from ENV_FILE and never replaces a real one" and "refuses an ENV_FILE that is not there" |
| Neither provider SDK is loaded in mock mode | `tests/lazy-sdk.test.ts` "loads neither provider SDK in mock mode" |
| SSE frames split across network reads are reassembled, not dropped | `web/tests/sse.test.ts` "holds a frame split across two chunks until the rest arrives" (mutation-checked: stop retaining the buffer and it fails) |
| An event type the client does not know is ignored, not thrown | `web/tests/sse.test.ts` "ignores an event type it does not know instead of throwing" |
| Streamed tokens are joined into one answer | `web/tests/App.test.tsx` "joins streamed tokens into one answer" |
| Every tool call is shown with the input it was given | `web/tests/App.test.tsx` "shows each tool call with the input it was given" |
| A failed tool result is marked failed, not hidden | `web/tests/App.test.tsx` "marks a failed tool result as failed rather than hiding it" (mutation-checked: render every result as ok and it fails) |
| An in-flight failure arriving as an error FRAME is surfaced | `web/tests/App.test.tsx` "renders an in-flight failure that arrived as an error FRAME" |
| A request rejected before the stream starts is surfaced as a status | `web/tests/App.test.tsx` "reports a rejected request, which arrives as a real status and not a frame" |
| The Angular client reassembles frames split across reads | `web-ng/src/lib/sse.spec.ts` "holds a frame split across two chunks until the rest arrives" (mutation-checked: stop retaining the buffer and it fails) |
| The Angular client ignores an event type it does not know | `web-ng/src/lib/sse.spec.ts` "ignores an event type it does not know instead of throwing" (mutation-checked: drop the known-type filter and it fails) |
| The Angular client joins streamed tokens into one answer | `web-ng/src/app/app.spec.ts` "joins streamed tokens into one answer" (mutation-checked: overwrite instead of accumulate and it fails) |
| The Angular client shows each tool call with its input | `web-ng/src/app/app.spec.ts` "shows each tool call with the input it was given" (mutation-checked: stop rendering the input and it fails) |
| The Angular client marks a failed tool result as failed | `web-ng/src/app/app.spec.ts` "marks a failed tool result as failed rather than hiding it" (mutation-checked: render every result as ok and it fails) |
| The Angular client surfaces an in-flight error FRAME | `web-ng/src/app/app.spec.ts` "renders an in-flight failure that arrived as an error FRAME" |
| The Angular client surfaces a pre-stream rejection as a status | `web-ng/src/app/app.spec.ts` "reports a rejected request, which arrives as a real status and not a frame" (mutation-checked: skip the not-ok branch and it fails) |
| A URL Fastify cannot decode is answered as problem+json, with the path encoded and capped | `tests/routes.test.ts` "answers a path Fastify cannot decode with problem+json, markup encoded and capped" |
| A request that is not HTTP is answered as problem+json, and a log line carries its request id | `tests/real-http.test.ts` "answers a request that is not HTTP with problem+json" (mutation-checked: drop the log call and it fails) |
| Request headers over the size limit are answered as 431 problem+json | `tests/real-http.test.ts` "answers request headers over the size limit as 431 problem+json" (mutation-checked: stop recognizing header overflow and it fails) |
| An over-long path parameter is 414 problem+json, not a malformed path | `tests/routes.test.ts` "answers an over-long path parameter as 414 problem+json, not as a malformed path" (mutation-checked: stop recognizing the parameter error and it fails) |
| The reported tool-call input is the input the model supplied, on both routes | `tests/routes.test.ts` "returns the full run as JSON", `tests/sse.test.ts` "streams the run as typed event frames ending in done" |
| A run the model cut off at its token limit is `truncated`, not `done` | `tests/agent-loop.test.ts` "reports a run the model cut off at its token limit as truncated, not done" |
| That run is a 500 `truncated` on the JSON route and a `truncated` error frame on the stream | `tests/routes.test.ts` "answers a run cut off at the output token limit as 500 truncated, on either route" (mutation-checked: drop the status mapping and it fails) |
| A failure writing a frame sends a fixed message, not the error text | `tests/sse.test.ts` "sends a fixed message, not the error text, when writing a frame fails" |
| `unit_convert` refuses a temperature below absolute zero | `tests/tools.test.ts` "refuses a temperature below absolute zero instead of converting it" |
| Both clients say "run complete" only after `done`, and "run stopped" after Stop | `web/tests/App.test.tsx` and `web-ng/src/app/app.spec.ts` "how a run ends" |
| Both clients end the run at its terminal frame | `web/tests/chat.test.ts` and `web-ng/src/lib/chat.spec.ts` "ends at the terminal frame, even if the body stays open or holds more" and "ends at an error frame too, and gives the body back" |
| Both clients report a stream that ended with no `done` or `error` frame | `web/tests/chat.test.ts` and `web-ng/src/lib/chat.spec.ts` "reports a stream that ended without done or error as incomplete" |

## The web clients

Two front ends over one backend. Both are a single page, both speak the same
typed event contract, and neither adds a router, a state library or a
component library.

### React, in `web/`

A single page in `web/`, React and TypeScript, no router and no state library.
It exists to make the event contract visible: tokens stream into the answer,
and every tool call is listed with the input the model supplied and the
result it returned, because "which tools ran and what came back" is the
question this service exists to answer and a chat bubble hides it.

```
npm run web        # vite dev server on :5173, proxying /v1 to :3000
npm run start      # the service itself on :3000, in another terminal
```

Two things in it are worth reading. `web/src/lib/sse.ts` does its own SSE
framing, because `EventSource` only issues GET requests and this endpoint is a
POST; a network read splits frames wherever it likes and the parser has to hold
a partial one until the rest arrives. And the client handles the API's
deliberate asymmetry: a bad request is refused with a real 400 and problem+json
before the stream starts, while a failure after the first frame can only arrive
as an `error` event. Those do not look alike and both are tested.

### Angular, in `web-ng/`

The same page, standalone components, signals, and Angular 22's zoneless
change detection. `zone.js` is not installed at all: every piece of state is a
signal, so the view updates because a signal changed rather than because
something patched `setTimeout`. That matters for a token stream, which arrives
inside an async read loop.

```
cd web-ng && npm ci
npm start          # ng serve on :4200, proxying /v1 to :3000
npm test           # 31 tests
```

Open http://localhost:4200 and not `http://127.0.0.1:4200`. The dev server binds
IPv6 loopback only, so the dotted-quad address is refused. The React client's
dev server does the same thing on :5173.

It is a separate npm package, with its own LOCKFILE, and it had to be. Two
things disagree and neither can be talked out of it: Angular 22 pins TypeScript
6.0 while the service is on 7, and it needs Node 22.22.3 or newer while the
service and the React client also support Node 20. Its tests run on jsdom, and
the root has no jsdom at all: the jsdom 30 its vitest would have resolved fails
to load on Node 20, so the React client tests run on happy-dom. Two lockfiles
cost one extra `npm ci` in CI and settle both.

The SSE parser is vendored into each client rather than shared, and the two
copies are CHARACTER-IDENTICAL. Sharing a module across two npm packages on
different TypeScript and Vite versions is the thing being avoided; each client
compiles and tests the parser under its own toolchain, and
`tests/sse-parity.test.ts` compares the two files byte for byte, comments
included, so it fails if the copies ever drift apart.

Be precise about what that buys, because it is not independent verification. A
copy cannot notice a contract change the original missed; both copies would miss
it identically. What the duplication demonstrates is that the parser compiles
and passes under two toolchains, which is a real claim and a smaller one. Both
copies are tested and both are mutation-checked. In each of
`web/tests/sse.test.ts` and `web-ng/src/lib/sse.spec.ts`
"holds a frame split across two chunks until the rest arrives" fails when that
copy stops retaining its buffer.

`npm run typecheck` HERE RUNS `ngc`, NOT `tsc`, and the difference is not
pedantic. Plain `tsc` typechecks the TypeScript and never opens a template, so
it exits 0 on a component bound to entirely the wrong type. That was verified
by binding an `AgentEvent[]` to a `string` input: `tsc --noEmit`
passed, `ngc` failed with TS2322, and the production build failed too. It is
the same shape as a root tsconfig that does not include `web/`, which leaves
the React client untypechecked entirely while every check still passes.

## Quickstart

`package.json` declares Node 20.19, 22.12 or 24 and newer, the releases that
Vite and Vitest both declare. CI runs the service and React suites on Node 20,
22 and 24. The Angular client declares Node 22.22.3, 24.15 or 26 and newer, as
Angular 22 does, and CI runs it on 22 and 24. On Node 20, `npm ci` prints an engine warning
for `@testing-library/jest-dom`, a test-only package that declares Node 22; the
suites pass there.

```
npm ci
npm test          # 144 tests, fully offline (115 service, 29 React client)
npm run demo      # end-to-end over real HTTP with the mock provider
npm run dev       # start on http://127.0.0.1:3000
```

Try it:

```
curl -s localhost:3000/healthz
curl -s -X POST localhost:3000/v1/chat \
  -H 'content-type: application/json' \
  -d '{"message": "calc: (2 + 3) * 4 ^ 2"}'
curl -N -X POST localhost:3000/v1/chat/stream \
  -H 'content-type: application/json' \
  -d '{"message": "define: audit trail"}'
```

`SAMPLE_RUN.md` holds a verbatim capture of the demo output.

## API

- `POST /v1/chat` runs the agent and returns the whole run as JSON: answer,
  iteration count, and every tool call with the input the model supplied,
  whether the tool accepted it, and its result. The input is reported as sent;
  the executor receives only the validated form. Both routes take a `message`
  of 1 to 4000 characters and an optional `system` of 1 to 2000, counted in
  Unicode code points, so a character outside the Basic Multilingual Plane
  counts once.
- `POST /v1/chat/stream` returns `text/event-stream`. Frames are typed agent
  events: `token`, `tool_call`, `tool_result`, then exactly one terminal
  `done` or `error` frame. One asymmetry is deliberate: after the stream
  starts the HTTP status is already sent, so in-flight failures arrive as an
  `error` frame, while invalid request bodies, including a body that is not
  JSON at all, are rejected with a real 400 before any frame is written.
- `GET /healthz` reports the active provider and registered tools.
- Every error response is `application/problem+json` with a stable `code` and
  the request id for correlation with the structured logs. Each of the
  service's own outcomes has its own status: a client that disconnected is 499,
  the server time limit is 504 `timeout`, a model that stops at a token limit
  is 500 `truncated`, a model that declines to answer is 422 `refused`, and a
  provider failure is 502 `provider_error` with a fixed message, its cause
  logged under the request id rather than sent to the client. On the stream,
  that request id is the `x-request-id` response header.

## Real models

The service switches from the offline mock to a real model when `AGENT_PROVIDER`
is set to `anthropic` or `openai` and the matching API key is present in the
environment:

```
AGENT_PROVIDER=anthropic npm run demo
AGENT_PROVIDER=openai    npm run demo
```

Provider selection requires both the provider name and its credential; with
either one missing or blank the service runs the offline mock, so tests never
depend on the network. A provider name it does not know, or a setting out of
range, stops it at startup with a message naming the setting. Both provider
SDKs are imported lazily and are not loaded at all in mock mode. Credentials
come from the environment, a gitignored `.env`, or an `ENV_FILE` pointing at a
file of variables; real environment variables always win over file values,
which is what makes the per-run `AGENT_PROVIDER=` switch work.

`ANTHROPIC_MODEL` and `OPENAI_MODEL` choose the model. The service has been run
by hand against Claude Opus 5.6, Claude Sonnet 5, GPT-4o and GPT-6.1 Terra,
each through a run with more than one tool call. `MAX_TOKENS` covers a model's
thinking as well as its answer, so a model that thinks at length needs more
than the default of 1024. Claude's thinking blocks go back to it unchanged with
the tool results and are never sent to a client. GPT-6.1 Terra refuses tools
together with reasoning on Chat Completions, the API this adapter uses; set
`OPENAI_REASONING_EFFORT=none` for it. The variable is not sent unless it is set.

## Design notes

- The mock provider scripts realistic behavior (tool calls, multi-turn
  results, a run that never terminates, a schema-invalid call) so the loop's
  guardrails are exercised deterministically. The non-terminating script
  exists purely to prove the iteration cap works. Like a real model, the mock
  can only call a tool it was offered, so a loop that stops sending its tools
  stops getting tool calls back and the suite notices.
- Tool inputs cross two boundaries and are validated at both: the HTTP body by
  the route schema, the model's tool arguments by the tool schema.
- Cancellation is one `AbortSignal` combining client disconnect and a server
  timeout; disconnect is detected on the response side (`close` before the
  response finished writing), which the regression test in
  `tests/real-http.test.ts` exists to protect. The same file asserts at the
  provider, over a real socket, that both a disconnect and the time limit
  cancel the run. The loop yields to the event loop once per iteration so
  those signals, which arrive as socket and timer events, can be observed.

## Scope

This is a learning project on a small scale. It has no persistence, no
authentication, no rate limiting, and one worked toolset; those are seams, not
oversights. The design mirrors the discipline of my other portfolio repos
([prompt-injection-benchmark](https://github.com/jkelly-dev1/prompt-injection-benchmark),
[ai-data-boundary-proxy](https://github.com/jkelly-dev1/ai-data-boundary-proxy),
[llm-eval-gate](https://github.com/jkelly-dev1/llm-eval-gate),
[least-privilege-agent](https://github.com/jkelly-dev1/least-privilege-agent),
[citation-abstention-rag](https://github.com/jkelly-dev1/citation-abstention-rag),
[temporal-multi-agent](https://github.com/jkelly-dev1/temporal-multi-agent),
[agentic-review-gate](https://github.com/jkelly-dev1/agentic-review-gate),
[federated-retrieval-router](https://github.com/jkelly-dev1/federated-retrieval-router),
[hardened-mcp-server](https://github.com/jkelly-dev1/hardened-mcp-server),
[vlm-extraction-integrity](https://github.com/jkelly-dev1/vlm-extraction-integrity),
[llm-observability-stack](https://github.com/jkelly-dev1/llm-observability-stack),
[ai-compliance-checker](https://github.com/jkelly-dev1/ai-compliance-checker),
[airgapped-ai-bundle](https://github.com/jkelly-dev1/airgapped-ai-bundle),
[agent-sandbox-escape](https://github.com/jkelly-dev1/agent-sandbox-escape),
[parser-eval](https://github.com/jkelly-dev1/parser-eval)):
claims backed by tests, mutation checks on the tests that matter, and behavior
verified over real transports before publishing.

## License

MIT
