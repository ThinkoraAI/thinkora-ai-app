const express = require("express");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const User = require("../models/User");

const router = express.Router();

function auth(req, res, next) {
  const token = req.headers.authorization?.split(" ")[1];
  if (!token) return res.status(401).json({ error: "NO_TOKEN" });

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.user = decoded;
    next();
  } catch {
    res.status(401).json({ error: "INVALID_TOKEN" });
  }
}

router.post("/set-pin", auth, async (req, res) => {
  const { pin } = req.body;
  if (!pin || pin.length < 4)
    return res.status(400).json({ error: "PIN_TOO_SHORT" });

  const pinHash = await bcrypt.hash(pin, 10);

  await User.findOneAndUpdate(
    { email: req.user.email },
    { appLockEnabled: true, pinHash }
  );

  res.json({ message: "🔐 App lock enabled" });
});

router.post("/verify-pin", auth, async (req, res) => {
  const { pin } = req.body;
  const user = await User.findOne({ email: req.user.email });

  if (!user || !user.appLockEnabled)
    return res.json({ message: "NO_LOCK" });

  const valid = await bcrypt.compare(pin, user.pinHash);
  if (!valid) return res.status(401).json({ error: "WRONG_PIN" });

  res.json({ message: "UNLOCKED" });
});

router.post("/disable-lock", auth, async (req, res) => {
  await User.findOneAndUpdate(
    { email: req.user.email },
    { appLockEnabled: false, pinHash: null }
  );
  res.json({ message: "🔓 App lock disabled" });
});

module.exports = { router, auth };
