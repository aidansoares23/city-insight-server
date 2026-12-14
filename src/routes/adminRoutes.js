const express = require("express");
const c = require("../controllers/adminController");
const { requireAdmin } = require("../middleware/requireAdmin");

const router = express.Router();

// Every route: signed in, CSRF header on writes, and email on ADMIN_EMAILS.
router.use(requireAdmin);
// Admin data is per-person and changes constantly: never cache it.
router.use((_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

router.get("/overview", c.getOverview);

router.get("/settings/ai", c.getAiSettings);
router.put("/settings/ai", c.setAiSettings);

router.get("/reviews", c.listReviews);
router.post("/reviews/:reviewId/hide", c.hideReview);
router.post("/reviews/:reviewId/unhide", c.unhideReview);
router.delete("/reviews/:reviewId", c.deleteReview);
router.get("/reports", c.listReports);
router.post("/reports/:reviewId/dismiss", c.dismissReports);
router.get("/question-reports", c.listQuestionReports);
router.post("/question-reports/remove", c.removeQuestionPost);
router.post("/question-reports/dismiss", c.dismissQuestionReports);

router.post("/data/livability", c.runLivability);
router.post("/data/reload", c.reloadData);
router.post("/data/resync", c.resyncCity);
router.post("/data/summary", c.regenerateSummary);
router.post("/data/attractions", c.refreshAttractions);
router.get("/data/runs", c.listDataRuns);
router.get("/data/history/:slug", c.getCityHistory);

router.get("/users", c.listUsers);
router.post("/users/:uid/quota-reset", c.resetAskQuota);
router.post("/users/:uid/suspend", c.setSuspended);

module.exports = router;
