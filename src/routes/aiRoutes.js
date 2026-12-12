const express = require("express");
const { getAiStatus, runAiQuery, getAiSession, listAiSessions, deleteAiSession } = require("../controllers/aiController");
const { requireAuth } = require("../middleware/requireAuth");
const { userAiQuotaMiddleware } = require("../middleware/rateLimiter");
const { rejectSuspended } = require("../middleware/rejectSuspended");
const { requireAiFeature } = require("../middleware/requireAiFeature");

const router = express.Router();

router.get("/status", getAiStatus);
// The switch check comes before the quota, so a refused question costs nothing.
router.post("/query", requireAuth, rejectSuspended, requireAiFeature("ask"), userAiQuotaMiddleware, runAiQuery);
router.get("/sessions", requireAuth, listAiSessions);
router.get("/session/:sessionId", requireAuth, getAiSession);
router.delete("/session/:sessionId", requireAuth, deleteAiSession);

module.exports = router;
