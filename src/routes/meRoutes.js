const express = require("express");
const { requireAuth } = require("../middleware/requireAuth");
const { validateSlugParam } = require("../middleware/validateSlug");
const {
  getMe,
  updateProfile,
  deleteAccount,
  listMyReviews,
  listMyFavorites,
  getFavorite,
  addFavorite,
  removeFavorite,
  setLivabilityWeights,
  setHomeCity,
  setInterests,
  listMyQuestions,
  markAnswersSeen,
} = require("../controllers/meController");

const router = express.Router();

// Every /api/me route needs a signed-in user.
router.use(requireAuth);
router.param("slug", validateSlugParam);

router.get("/", getMe);
router.patch("/", updateProfile);
router.put("/livability-weights", setLivabilityWeights);
router.put("/home-city", setHomeCity);
router.put("/interests", setInterests);
router.get("/questions", listMyQuestions);
router.post("/questions/seen", markAnswersSeen);
router.delete("/", deleteAccount);
router.get("/reviews", listMyReviews);

router.get("/favorites", listMyFavorites);
router.get("/favorites/:slug", getFavorite);
router.put("/favorites/:slug", addFavorite);
router.delete("/favorites/:slug", removeFavorite);

module.exports = router;
