---
name: create-streaming-route
description: >
  Use when adding a Next.js Route Handler that streams Server-Sent Events to the browser —
  either token streaming from the Messages API (chat/decompose/agents) or a Managed Agents
  event stream (build). Establishes the consistent SSE pattern Forge Web uses everywhere.
---

# Skill: Create a Streaming (SSE) Route Handler

Produce a Next.js App Router Route Handler that streams tokens or events to the client over SSE, backed by the shared Anthropic layer (`lib/anthropic`), so all streaming endpoints behave consistently and survive on a container host.

---

## Process

### Step 1: Choose the source

- **Messages API token stream** (PRD Chat, Pipeline): `client.messages.stream(...)` with a Forge skill markdown as `system` (via `lib/forge`).
- **Managed Agents event stream** (Orchestrated Build): open the session event stream **before** sending the kickoff; forward `agent.*` / `session.*` events.

Never call the Anthropic API directly from a route — always go through `lib/anthropic`, so the key stays server-side and the CMA beta surface stays isolated.

### Step 2: Stream to the client

Return a `ReadableStream` with SSE framing. Keep the connection long-lived (container host, per NF-02).

```typescript
// app/api/<name>/route.ts
export async function POST(req: Request) {
  await requireUser(req); // auth gate + usage-limit check (auth-admin layer)
  const body = await req.json();

  const stream = new ReadableStream({
    async start(controller) {
      const enc = new TextEncoder();
      const send = (event: string, data: unknown) =>
        controller.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      try {
        // Messages: for await (const delta of anthropic.streamChat(...)) send("delta", delta)
        // CMA:      for await (const ev of anthropic.streamSession(...)) send(ev.type, ev)
        send("done", {});
      } catch (err) {
        send("error", { message: toClientError(err) }); // typed Anthropic 429/5xx handling (NF-05)
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" },
  });
}
```

### Step 3: Persist and meter

As the stream progresses, persist generated content through the persistence layer and record token usage (from the Anthropic response `usage`) through the usage layer. Do not block the stream on these writes.

### Step 4: Handle reconnect (CMA builds)

For Managed Agents streams, support reconnect-with-consolidation: on a new connection, fetch event history and dedupe by event ID before tailing live, so no events are lost (NF-04).

---

## Reference

See [Product Vision](../../../../docs/product-vision.md) Section 6.3 (Key APIs) and Section 7 (NF-02, NF-05), and the consuming features ([PRD Chat](../../../../docs/features/prd-chat.md) / [Pipeline: Decompose](../../../../docs/features/pipeline-decompose.md)).
