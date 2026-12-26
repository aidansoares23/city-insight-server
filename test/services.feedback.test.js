const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { setMock, fresh } = require("./helpers");

describe("feedbackService.submitFeedback", () => {
  let added;
  let svc;
  beforeEach(() => {
    added = [];
    setMock("src/config/firebase.js", {
      db: { collection: (name) => ({ add: async (doc) => (added.push([name, doc]), { id: "f1" }) }) },
      admin: { firestore: { FieldValue: { serverTimestamp: () => "ts" } } },
    });
    svc = fresh("src/services/feedbackService.js");
  });

  it("stores trimmed feedback with the page path only", async () => {
    await svc.submitFeedback({ message: "  SLO ranks too low ", page: "/cities/slo?q=secret", contact: " me@x.com ", signedIn: true });
    assert.deepEqual(added, [["feedback", { message: "SLO ranks too low", page: "/cities/slo", contact: "me@x.com", signedIn: true, createdAt: "ts" }]]);
  });

  it("rejects empty and overlong messages", async () => {
    await assert.rejects(svc.submitFeedback({ message: " a " }), (e) => e.status === 400);
    await assert.rejects(svc.submitFeedback({ message: "x".repeat(svc.MAX_MESSAGE + 1) }), (e) => e.status === 400);
    assert.equal(added.length, 0);
  });

  it("drops a page that isn't a site path and keeps anonymous senders anonymous", async () => {
    await svc.submitFeedback({ message: "hello there", page: "https://evil.example/x" });
    assert.equal(added[0][1].page, null);
    assert.equal(added[0][1].signedIn, false);
    assert.equal(added[0][1].contact, null);
  });

  it("keeps optional details only when they're valid", async () => {
    await svc.submitFeedback({
      message: "map is cut off",
      details: { kind: "bug", impact: "annoying", steps: "  open Redding on my phone ", device: { browser: "Firefox 140 / iOS", viewport: "390x844" } },
    });
    const doc = added[0][1];
    assert.equal(doc.kind, "bug");
    assert.equal(doc.impact, "annoying");
    assert.equal(doc.steps, "open Redding on my phone");
    assert.deepEqual(doc.device, { browser: "Firefox 140 / iOS", viewport: "390x844" });
  });

  it("drops unknown or malformed details instead of refusing the message", async () => {
    await svc.submitFeedback({
      message: "hello there",
      details: { kind: "<script>", impact: "extreme", steps: "   ", device: { viewport: "huge" } },
    });
    const doc = added[0][1];
    for (const field of ["kind", "impact", "steps", "device"]) assert.equal(field in doc, false, field);
  });

  it("stops at the site-wide daily ceiling", async () => {
    for (let i = 0; i < svc.MAX_PER_DAY; i++) await svc.submitFeedback({ message: "hello there" });
    await assert.rejects(svc.submitFeedback({ message: "one too many" }), (e) => e.status === 429 && e.code === "FEEDBACK_BUSY");
    assert.equal(added.length, svc.MAX_PER_DAY);
  });

  it("anonymous spam that hits the ceiling doesn't shut out signed-in senders", async () => {
    for (let i = 0; i < svc.MAX_PER_DAY; i++) await svc.submitFeedback({ message: "spam spam" });
    await assert.rejects(svc.submitFeedback({ message: "more spam" }), (e) => e.code === "FEEDBACK_BUSY");
    await svc.submitFeedback({ message: "the map is broken", signedIn: true });
    assert.equal(added.at(-1)[1].message, "the map is broken");
  });

  it("signed-in senders have their own, larger ceiling", async () => {
    for (let i = 0; i < svc.MAX_SIGNED_IN_PER_DAY; i++) await svc.submitFeedback({ message: "hello there", signedIn: true });
    await assert.rejects(svc.submitFeedback({ message: "one too many", signedIn: true }), (e) => e.code === "FEEDBACK_BUSY");
    assert.ok(svc.MAX_SIGNED_IN_PER_DAY > svc.MAX_PER_DAY);
  });
});
