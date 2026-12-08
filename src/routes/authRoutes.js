const express = require("express");
const { login, logout, logoutAll } = require("../controllers/authController");
const { requireCsrfHeader } = require("../middleware/csrf");
const { requireAuth } = require("../middleware/requireAuth");

const router = express.Router();

router.post("/login", requireCsrfHeader, login);
router.post("/logout", requireCsrfHeader, logout);
// requireAuth also enforces the CSRF header on POST.
router.post("/logout-all", requireAuth, logoutAll);

module.exports = router;
