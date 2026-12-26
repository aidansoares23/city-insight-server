const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { setMock } = require("./helpers");

// Scripted Anthropic client: each call shifts the next canned response.
let script = [];
let requests = [];

setMock("src/config/anthropic.js", {
  AI_MODEL: "test-model",
  anthropicClient: {
    messages: {
      async create(params) {
        requests.push(params);
        const next = script.shift();
        if (next instanceof Error) throw next;
        return next;
      },
      // Streams the scripted message: one text_delta per text block, then finalMessage().
      stream(params) {
        requests.push(params);
        const next = script.shift();
        return {
          async *[Symbol.asyncIterator]() {
            if (next instanceof Error) throw next;
            for (const block of next.content) {
              if (block.type === "text") yield { type: "content_block_delta", delta: { type: "text_delta", text: block.text } };
            }
          },
          async finalMessage() { return next; },
        };
      },
    },
  },
});
setMock("src/services/ai/tools.js", { AI_TOOLS: [] });

const toolCalls = [];
setMock("src/services/ai/moreTools.js", {
  getLocalKnowledge: async () => ({ found: true }),
  getThingsToDo: async () => ({ found: true }),
  getWeatherByMonth: async () => ({ found: true }),
  driveTimes: async () => ({ found: true }),
});
setMock("src/services/ai/queryService.js", {
  async getCity(name) { toolCalls.push(["getCity", name]); return { found: true, cities: [{ slug: "fresno-ca" }] }; },
  async aggregateReviews() { return { found: false }; },
  async compareCities() { return { cities: [] }; },
  async rankCities(metric, limit, state, order) {
    toolCalls.push(["rankCities", metric, limit, state, order]);
    return { metric, cities: [{ rank: 1, slug: "irvine-ca" }] };
  },
  async filterCities() { return { cities: [] }; },
});
setMock("src/services/cityService.js", {
  async fetchAllCityRows() { return [{ name: "Irvine", state: "CA" }, { name: "Fresno", state: "CA" }]; },
});

const { answerQuery, referencedCities, toModelHistory, statusFor } = require("../src/services/ai/agent");
const { createMessage } = require("../src/services/ai/model");

const text = (t) => ({ stop_reason: "end_turn", content: [{ type: "text", text: t }] });

beforeEach(() => {
  script = [];
  requests = [];
  toolCalls.length = 0;
});

describe("ai agent", () => {
  it("ranking questions pre-run rankCities and only ask the model to format", async () => {
    script = [text("**Irvine** is safest.")];
    const { response, toolCallTrace } = await answerQuery({ userQuery: "safest city in California" });

    assert.equal(response, "**Irvine** is safest.");
    assert.deepEqual(toolCalls, [["rankCities", "safetyScore", 10, "CA", "desc"]]);
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].tool_choice, { type: "none" });
    assert.equal(requests[0].model, "test-model");
    assert.equal(toolCallTrace.length, 1);
  });

  it("other questions run the tool loop until end_turn", async () => {
    script = [
      { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "getCity", input: { name: "Fresno" } }] },
      text("Fresno is in the Central Valley."),
    ];
    const { response, toolCallTrace } = await answerQuery({ userQuery: "tell me about Fresno" });

    assert.equal(response, "Fresno is in the Central Valley.");
    assert.deepEqual(toolCalls, [["getCity", "Fresno"]]);
    assert.equal(requests.length, 2);
    // Second request carries the tool_use + tool_result pair.
    const last = requests[1].messages.at(-1);
    assert.equal(last.content[0].type, "tool_result");
    assert.equal(last.content[0].tool_use_id, "t1");
    assert.equal(toolCallTrace[0].tool, "getCity");
  });

  it("the system prompt lists cities in sorted order", async () => {
    script = [text("ok")];
    await answerQuery({ userQuery: "hello" });
    assert.match(requests[0].system[0].text, /Fresno, CA\nIrvine, CA/);
  });

  it("returns a friendly message if the model gives no text", async () => {
    script = [text("")];
    const { response } = await answerQuery({ userQuery: "hello" });
    assert.match(response, /couldn't finish/);
  });

  it("maps SDK errors (e.g. 401 bad key) to 503 AI_UNAVAILABLE", async () => {
    script = [Object.assign(new Error("invalid x-api-key"), { status: 401 })];
    const original = console.error;
    console.error = () => {};
    try {
      await assert.rejects(createMessage({ messages: [] }), (err) => {
        assert.equal(err.status, 503);
        assert.equal(err.code, "AI_UNAVAILABLE");
        return true;
      });
    } finally {
      console.error = original;
    }
  });

  it("a question naming a city skips the ranking shortcut", async () => {
    script = [text("Fresno is not the safest.")];
    await answerQuery({ userQuery: "Is Fresno the safest city?" });
    assert.equal(toolCalls.length, 0);
    assert.equal(requests[0].tool_choice, undefined);
  });

  it("follow-ups skip the ranking shortcut and send only role + text history", async () => {
    script = [text("Of those, Irvine.")];
    const history = [
      { role: "user", content: "compare Irvine and Fresno" },
      { role: "assistant", content: "Here they are.", cities: [{ slug: "irvine-ca" }] },
    ];
    await answerQuery({ userQuery: "which is the safest?", history });
    assert.equal(toolCalls.length, 0);
    assert.deepEqual(requests[0].messages[1], { role: "assistant", content: "Here they are." });
  });

  it("a refusal becomes a friendly message instead of an error", async () => {
    script = [{ stop_reason: "refusal", stop_details: { category: "general_harms" }, content: [] }];
    const original = console.warn;
    console.warn = () => {};
    try {
      const { response, cities } = await answerQuery({ userQuery: "hello" });
      assert.match(response, /can't help with that/);
      assert.deepEqual(cities, []);
    } finally {
      console.warn = original;
    }
  });

  it("answer text skips leading thinking blocks", async () => {
    script = [{ stop_reason: "end_turn", content: [{ type: "thinking", thinking: "", signature: "x" }, { type: "text", text: "Hi." }] }];
    const { response } = await answerQuery({ userQuery: "hello" });
    assert.equal(response, "Hi.");
  });

  it("failed tools are marked is_error", async () => {
    script = [
      { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "nope", input: {} }] },
      text("Sorry."),
    ];
    await answerQuery({ userQuery: "hello" });
    assert.equal(requests[1].messages.at(-1).content[0].is_error, true);
  });
});

describe("referencedCities", () => {
  it("collects unique cities and a compare pair, skipping errors", () => {
    const { cities, compare } = referencedCities([
      { tool: "compareCities", result: { cities: [{ slug: "a", name: "A", state: "CA" }, { found: false }, { slug: "b", name: "B", state: "CA" }] } },
      { tool: "getCity", result: { found: true, cities: [{ slug: "a", name: "A", state: "CA" }] } },
      { tool: "rankCities", result: { error: "bad" } },
    ]);
    assert.deepEqual(cities.map((c) => c.slug), ["a", "b"]);
    assert.deepEqual(compare, ["a", "b"]);
  });

  it("toModelHistory drops display fields and empty messages", () => {
    assert.deepEqual(
      toModelHistory([{ role: "assistant", content: "x", cities: [] }, { role: "user", content: "" }]),
      [{ role: "assistant", content: "x" }],
    );
  });
});

describe("streaming", () => {
  it("emits a status per tool call, then the answer text", async () => {
    script = [
      { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "getCity", input: { name: "Fresno, CA" } }] },
      text("Fresno is warm."),
    ];
    const events = [];
    const { response } = await answerQuery({ userQuery: "tell me about Fresno", onEvent: (e) => events.push(e) });
    assert.equal(response, "Fresno is warm.");
    assert.deepEqual(events, [
      { type: "status", text: "Looking up Fresno" },
      { type: "text", text: "Fresno is warm." },
    ]);
  });

  it("clears text written before a tool call", async () => {
    script = [
      { stop_reason: "tool_use", content: [{ type: "text", text: "Let me check." }, { type: "tool_use", id: "t1", name: "getCity", input: { name: "Irvine" } }] },
      text("Irvine is safe."),
    ];
    const events = [];
    await answerQuery({ userQuery: "tell me about Irvine", onEvent: (e) => events.push(e) });
    assert.deepEqual(events.map((e) => e.type), ["text", "reset", "status", "text"]);
  });

  it("the ranking shortcut reports its step too", async () => {
    script = [text("Irvine.")];
    const events = [];
    await answerQuery({ userQuery: "safest city", onEvent: (e) => events.push(e) });
    assert.deepEqual(events[0], { type: "status", text: "Ranking cities by safety" });
  });

  it("statusFor names compared cities in plain words", () => {
    assert.equal(statusFor("compareCities", { cities: ["Fresno, CA", "Irvine", "Chico"] }), "Comparing Fresno, Irvine and Chico");
    assert.equal(statusFor("aggregateReviews", { cityName: "Chico, CA" }), "Reading what residents say about Chico");
  });
});
