const express = require("express");
const { getAiStatus, runAiQuery, getAiSession, listAiSessions, deleteAiSession } = require("../controllers/aiController");
const { requireAuth } = require("../middleware/requireAuth");
const { userAiQuotaMiddleware } = require("../middleware/rateLimiter");
const { rejectSuspended } = require("../middleware/rejectSuspended");

const router = express.Router();

router.get("/status", getAiStatus);
router.post("/query", requireAuth, rejectSuspended, userAiQuotaMiddleware, runAiQuery);
router.get("/sessions", requireAuth, listAiSessions);
router.get("/session/:sessionId", requireAuth, getAiSession);
router.delete("/session/:sessionId", requireAuth, deleteAiSession);

module.exports = router;
