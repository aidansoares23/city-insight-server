const express = require("express");
const { getAiStatus, runAiQuery, getAiSession } = require("../controllers/aiController");
const { requireAuth } = require("../middleware/requireAuth");
const { userAiQuotaMiddleware } = require("../middleware/rateLimiter");
const { rejectSuspended } = require("../services/admin/suspension");

const router = express.Router();

router.get("/status", getAiStatus);
router.post("/query", requireAuth, rejectSuspended, userAiQuotaMiddleware, runAiQuery);
router.get("/session/:sessionId", requireAuth, getAiSession);

module.exports = router;
