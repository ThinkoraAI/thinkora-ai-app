const express = require("express");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const User = require("../models/User");

const router = express.Router();

// 🔐 Verify Paystack webhook signature
function verifyPaystackSignature(req) {
  const secret = process.env.PAYSTACK_SECRET_KEY;
  const hash = crypto
    .createHmac("sha512", secret)
    .update(JSON.stringify(req.body))
    .digest("hex");

  return hash === req.headers["x-paystack-signature"];
}

// ---------- VERIFY PAYMENT ----------
router.post("/verify", async (req, res) => {
  try {
    if (!verifyPaystackSignature(req)) {
      return res.status(401).json({ error: "INVALID_SIGNATURE" });
    }

    const event = req.body;

    if (event.event !== "charge.success") {
      return res.json({ received: true });
    }

    const { reference, metadata, amount, customer } = event.data;

    // 🔐 Decode user from metadata
    const decoded = jwt.verify(metadata.token, process.env.JWT_SECRET);
    const user = await User.findById(decoded.id);

    if (!user) {
      return res.status(404).json({ error: "USER_NOT_FOUND" });
    }

    // 💳 Determine plan
    const plan = metadata.plan; // "premium" | "premium_plus"
    const isStudent = metadata.student === true;

    user.plan = plan;

    // Optional: store billing info later
    user.lastPayment = {
      reference,
      amount: amount / 100,
      currency: "NGN",
      date: new Date()
    };

    await user.save();

    console.log(`✅ Payment verified for ${user.email} → ${plan}`);

    res.json({ success: true });
  } catch (err) {
    console.error("PAYSTACK VERIFY ERROR:", err);
    res.status(500).json({ error: "VERIFY_FAILED" });
  }
});

module.exports = router;
