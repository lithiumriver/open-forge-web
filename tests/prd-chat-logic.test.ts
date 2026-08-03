import { describe, expect, it } from "vitest";

/**
 * PRD Chat — client UI logic (PRD-FR-01…06 / ACC-03/04, NF-02/NF-05).
 *
 * The highest-risk client logic, isolated as pure functions so it runs under the
 * default Node/Vitest suite with NO DOM:
 *
 *  - SSE frame parsing + accumulation, INCLUDING partial frames split across
 *    arbitrary network chunk boundaries (delta → text accumulation, terminal
 *    done/error) — the load-bearing streaming path.
 *  - approval state → UI state (locked / approved / edited-since-approval).
 *  - section enumeration → per-section controls.
 *  - HTTP 429 usage-limit → user-facing message.
 */
import {
  approvalView,
  collectSseChunks,
  decodeStreamEvent,
  drainSseFrames,
  httpErrorMessage,
  INITIAL_STREAM_STATE,
  isUsageLimit,
  missingSectionsMessage,
  parseSseFrame,
  reduceStreamEvent,
  sectionControls,
  streamAnnouncement,
  approvalAnnouncement,
} from "@/components/prd/prd-chat-logic";

/** Encode a domain frame exactly as the server routes do. */
function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

describe("parseSseFrame", () => {
  it("parses event + data with the one optional leading space stripped", () => {
    expect(parseSseFrame('event: delta\ndata: {"text":"hi"}')).toEqual({
      event: "delta",
      data: '{"text":"hi"}',
    });
  });

  it("defaults the event name to `message` and joins multi-line data", () => {
    expect(parseSseFrame("data: a\ndata: b")).toEqual({
      event: "message",
      data: "a\nb",
    });
  });

  it("ignores comment and blank lines, and drops a frame with no data", () => {
    expect(parseSseFrame(": keep-alive")).toBeNull();
    expect(parseSseFrame("event: done")).toBeNull();
  });

  it("tolerates CRLF line endings", () => {
    expect(parseSseFrame("event: delta\r\ndata: x")).toEqual({
      event: "delta",
      data: "x",
    });
  });
});

describe("drainSseFrames", () => {
  it("returns complete frames and holds an incomplete tail as remainder", () => {
    const buffer = `${frame("delta", { text: "a" })}event: delta\ndata: {"text":"b"`;
    const { frames, rest } = drainSseFrames(buffer);
    expect(frames).toEqual([{ event: "delta", data: '{"text":"a"}' }]);
    expect(rest).toBe('event: delta\ndata: {"text":"b"');
  });

  it("holds everything back when no frame is yet complete", () => {
    const { frames, rest } = drainSseFrames("event: delta\ndata: {");
    expect(frames).toEqual([]);
    expect(rest).toBe("event: delta\ndata: {");
  });
});

describe("decodeStreamEvent", () => {
  it("decodes delta / done / error frames", () => {
    expect(
      decodeStreamEvent({ event: "delta", data: '{"text":"tok"}' }),
    ).toEqual({ type: "delta", text: "tok" });

    expect(decodeStreamEvent({ event: "done", data: '{"version":3}' })).toEqual(
      { type: "done", data: { version: 3 } },
    );

    expect(
      decodeStreamEvent({
        event: "error",
        data: '{"code":"rate_limit","message":"Slow down","retryable":true,"status":429}',
      }),
    ).toEqual({
      type: "error",
      code: "rate_limit",
      message: "Slow down",
      retryable: true,
      status: 429,
    });
  });

  it("degrades malformed JSON to an error event rather than throwing", () => {
    const evt = decodeStreamEvent({ event: "delta", data: "{not json" });
    expect(evt.type).toBe("error");
  });

  it("passes unknown event names through untouched", () => {
    expect(decodeStreamEvent({ event: "ping", data: "{}" })).toEqual({
      type: "unknown",
      event: "ping",
    });
  });
});

describe("reduceStreamEvent / streaming accumulation", () => {
  it("accumulates deltas then finalizes on done", () => {
    let state = INITIAL_STREAM_STATE;
    state = reduceStreamEvent(state, { type: "delta", text: "Hello" });
    state = reduceStreamEvent(state, { type: "delta", text: ", world" });
    expect(state).toMatchObject({ text: "Hello, world", phase: "streaming" });

    state = reduceStreamEvent(state, {
      type: "done",
      data: { turnId: "t1" },
    });
    expect(state).toMatchObject({
      text: "Hello, world",
      phase: "done",
      done: { turnId: "t1" },
    });
  });

  it("keeps the partial text when the stream errors mid-flight", () => {
    let state = reduceStreamEvent(INITIAL_STREAM_STATE, {
      type: "delta",
      text: "partial",
    });
    state = reduceStreamEvent(state, {
      type: "error",
      code: "server",
      message: "boom",
      retryable: true,
    });
    expect(state).toMatchObject({
      text: "partial",
      phase: "error",
      error: "boom",
    });
  });
});

describe("collectSseChunks — cross-chunk boundary buffering", () => {
  const full =
    frame("delta", { text: "The " }) +
    frame("delta", { text: "PRD" }) +
    frame("done", { turnId: "t9", version: 2 });

  it("accumulates identically regardless of how the bytes are chunked", () => {
    const whole = collectSseChunks([full]);
    expect(whole).toMatchObject({
      text: "The PRD",
      phase: "done",
      done: { turnId: "t9", version: 2 },
    });

    // Split at every single character — a frame boundary can fall anywhere.
    const perChar = collectSseChunks([...full]);
    expect(perChar.text).toBe("The PRD");
    expect(perChar.phase).toBe("done");

    // A pathological split straddling `\n\n` boundaries and the JSON body.
    const awkward = collectSseChunks([
      'event: delta\ndata: {"tex',
      't":"The "}\n\nevent: del',
      'ta\ndata: {"text":"PRD"}\n\nevent: done\nda',
      'ta: {"turnId":"t9","version":2}\n\n',
    ]);
    expect(awkward.text).toBe("The PRD");
    expect(awkward.phase).toBe("done");
  });

  it("flushes a final frame that has no trailing blank line", () => {
    const noTrailer =
      frame("delta", { text: "x" }) + 'event: done\ndata: {"turnId":"z"}';
    const state = collectSseChunks([noTrailer]);
    expect(state).toMatchObject({ text: "x", phase: "done" });
  });
});

describe("httpErrorMessage / isUsageLimit (429)", () => {
  it("prefers the server's message for a 429 usage-limit body", () => {
    const body = {
      error: {
        code: "USAGE_LIMIT_EXCEEDED",
        message: "You have used 1,000,000 of your 1,000,000 tokens this month.",
      },
    };
    expect(httpErrorMessage(429, body)).toBe(
      "You have used 1,000,000 of your 1,000,000 tokens this month.",
    );
    expect(isUsageLimit(429, body)).toBe(true);
    expect(isUsageLimit(200, body)).toBe(true); // code-based detection too
  });

  it("falls back to a stable per-status message when none is supplied", () => {
    expect(httpErrorMessage(429, null)).toMatch(/usage limit/i);
    expect(httpErrorMessage(404, null)).toMatch(/could not be found/i);
    expect(httpErrorMessage(500, null)).toBe("Request failed (500).");
  });
});

describe("sectionControls", () => {
  it("enumerates top-level numbered sections into controls", () => {
    const body = [
      "## 1. Overview",
      "Intro text.",
      "### 1.1 Not a section",
      "",
      "## 2. Goals",
      "Goals text.",
    ].join("\n");
    expect(sectionControls(body)).toEqual([
      { number: 1, title: "Overview", heading: "## 1. Overview" },
      { number: 2, title: "Goals", heading: "## 2. Goals" },
    ]);
  });

  it("returns no controls for an unparseable body", () => {
    expect(sectionControls("just prose, no headings")).toEqual([]);
  });
});

describe("approvalView — version-strict states", () => {
  it("is `no-prd` before anything is generated", () => {
    const v = approvalView({
      currentVersion: null,
      approvedVersion: null,
      approved: false,
    });
    expect(v.state).toBe("no-prd");
    expect(v.canApprove).toBe(false);
    expect(v.nextStageUnlocked).toBe(false);
  });

  it("is `locked` when a PRD exists but was never approved", () => {
    const v = approvalView({
      currentVersion: 1,
      approvedVersion: null,
      approved: false,
    });
    expect(v.state).toBe("locked");
    expect(v.canApprove).toBe(true);
    expect(v.nextStageUnlocked).toBe(false);
    expect(v.detail).toMatch(/locked/i);
  });

  it("is `approved` when the current version is approved", () => {
    const v = approvalView({
      currentVersion: 2,
      approvedVersion: 2,
      approved: true,
    });
    expect(v.state).toBe("approved");
    expect(v.canApprove).toBe(false);
    expect(v.nextStageUnlocked).toBe(true);
  });

  it("is `stale` when edited since approval (approvedVersion !== currentVersion)", () => {
    const v = approvalView({
      currentVersion: 3,
      approvedVersion: 2,
      approved: false,
    });
    expect(v.state).toBe("stale");
    expect(v.canApprove).toBe(true);
    expect(v.nextStageUnlocked).toBe(false);
    expect(v.detail).toMatch(/version 2/);
    expect(v.detail).toMatch(/version 3/);
  });
});

describe("announcements (ACC-03)", () => {
  it("announces stream phase transitions", () => {
    expect(streamAnnouncement("response", "streaming")).toMatch(/responding/i);
    expect(streamAnnouncement("response", "done")).toMatch(/complete/i);
    expect(streamAnnouncement("PRD", "error")).toMatch(/failed/i);
  });

  it("announces approval transitions with text (not color)", () => {
    expect(approvalAnnouncement("approved")).toMatch(/unlocked/i);
    expect(approvalAnnouncement("locked")).toMatch(/locked/i);
    expect(approvalAnnouncement("stale")).toMatch(/re-approve/i);
  });
});

describe("missingSectionsMessage (generation drift, Open Q#1)", () => {
  it("is null when nothing is missing", () => {
    expect(missingSectionsMessage({ missingSections: [] })).toBeNull();
    expect(missingSectionsMessage(undefined)).toBeNull();
  });

  it("names the missing section numbers", () => {
    const msg = missingSectionsMessage({ missingSections: [7, 12] });
    expect(msg).toMatch(/7, 12/);
  });
});
