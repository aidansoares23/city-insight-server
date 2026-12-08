const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

function setMock(relPath, exports) {
  const resolved = require.resolve(path.resolve(__dirname, "..", relPath));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
}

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
    },
  },
});
setMock("src/lib/aiTools.js", { AI_TOOLS: [] });

const toolCalls = [];
setMock("src/services/aiQueryService.js", {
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

const { answerQuery } = require("../src/services/ai/agent");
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
    assert.match(response, /wasn't able to complete/);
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
});
