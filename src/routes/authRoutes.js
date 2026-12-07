const express = require("express");
const { login, logout } = require("../controllers/authController");
const { requireCsrfHeader } = require("../middleware/csrf");

const router = express.Router();

router.post("/login", requireCsrfHeader, login);
router.post("/logout", requireCsrfHeader, logout);

module.exports = router;
