const express = require("express");
const { createPlan, listPlans, getPlan, updatePlan, deletePlan } = require("../controllers/planController");
const { requireAuth } = require("../middleware/requireAuth");
const { rejectSuspended } = require("../middleware/rejectSuspended");
const { requireAiFeature } = require("../middleware/requireAiFeature");
const { aiLimiter } = require("../middleware/rateLimiter");

const router = express.Router();

router.use(requireAuth);
// Making a plan runs the AI: same switch and per-IP limit as Ask, plus its own daily count.
router.post("/", aiLimiter, rejectSuspended, requireAiFeature("ask"), createPlan);
router.get("/", listPlans);
router.get("/:planId", getPlan);
router.patch("/:planId", rejectSuspended, updatePlan);
router.delete("/:planId", deletePlan);

module.exports = router;
