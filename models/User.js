const mongoose = require("mongoose");

const messageSchema = new mongoose.Schema({
  role: String,
  content: String,

  // Optional advanced data
  imageBase64: String,
  documentText: String,
  documentName: String,
  documentEnabled: Boolean
});

const conversationSchema = new mongoose.Schema({
  title: String,
  messages: [messageSchema]
});

const userSchema = new mongoose.Schema(
  {
    email: { type: String, unique: true },
    password: String,

    plan: { type: String, default: "free" }, // free | pro | pro_plus
    purpose: { type: String, default: "general" },

    subscription: {
      provider: String,     // paystack
      reference: String,
      tier: String,         // pro | pro_plus
      activatedAt: Date
    },

    // 🧠 MEMORY SYSTEM (STEP 19.2)
    memory: {
      // Existing fields (kept)
      name: String,
      language: { type: String, default: "English" },
      writingStyle: { type: String, default: "balanced" },
      interests: [String],
      voice: { type: String, default: "alloy" },

      // ✅ New long-term AI memory
      preferences: { type: [String], default: [] },
      facts: { type: [String], default: [] },
      style: { type: String, default: "default" },
      lastUpdated: { type: Date, default: Date.now }
    },

    dailyUsage: {
      count: { type: Number, default: 0 },
      lastReset: { type: Date, default: Date.now }
    },

    conversations: [conversationSchema]
  },
  { timestamps: true }
);

userSchema.index({
  "conversations.title": "text",
  "conversations.messages.content": "text"
});

module.exports = mongoose.model("User", userSchema);
