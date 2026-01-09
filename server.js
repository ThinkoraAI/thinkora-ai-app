require("dotenv").config();
const express = require("express");
const cors = require("cors");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const OpenAI = require("openai");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const os = require("os");
const pdfParse = require("pdf-parse");
const mammoth = require("mammoth");

const User = require("./models/User");

const { Document, Packer, Paragraph } = require("docx");
const PDFDocument = require("pdfkit");
const rateLimit = require("express-rate-limit");

const axios = require("axios");

const app = express();
const PORT = 3000;
const JWT_SECRET = process.env.JWT_SECRET;

// ---------------- BASIC SETUP ----------------
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// ---------------- RATE LIMITING ----------------
const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 300, // 300 requests per IP per window
  standardHeaders: true,
  legacyHeaders: false
});

app.use(globalLimiter);

// ---------------- AUTH ----------------
function auth(req, res, next) {
  const token = req.headers.authorization?.split(" ")[1];
  if (!token) return res.status(401).json({ error: "NO_TOKEN" });

  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: "INVALID_TOKEN" });
  }
}

// ---------------- DB ----------------
mongoose
  .connect(process.env.MONGO_URI)
  .then(() => console.log("✅ MongoDB connected"))
  .catch(console.error);

// ---------------- OPENAI ----------------
const client = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY
});

// ---------------- UPLOAD ----------------
const upload = multer({ storage: multer.memoryStorage() });

// ---------------- HELPERS ----------------
function resetDailyUsage(user) {
  const today = new Date().toDateString();
  if (new Date(user.dailyUsage.lastReset).toDateString() !== today) {
    user.dailyUsage.count = 0;
    user.dailyUsage.lastReset = new Date();
  }
}

function systemPrompt(user) {
  return `
 You are Thinkora, a smart AI assistant.

 Rules:
 - Respond in the user's language.
 - Match their writing style.
 - Be friendly, intelligent, and helpful.
 - NEVER mention ChatGPT or OpenAI.

 User purpose: ${user.purpose || "general"}

 User preferences:
 ${user.memory?.preferences?.join("\n") || "None"}

 User facts:
 ${user.memory?.facts?.join("\n") || "None"}

 Writing style:
 ${user.memory?.style || "Default"}
 `;
}


function lastImageFromConversation(convo) {
  for (let i = convo.messages.length - 1; i >= 0; i--) {
    if (convo.messages[i].imageBase64) {
      return convo.messages[i].imageBase64;
    }
  }
  return null;
}

// ⭐ STEP 18.3 helper
function lastDocumentFromConversation(convo) {
  for (let i = convo.messages.length - 1; i >= 0; i--) {
    if (convo.messages[i].documentText) {
      return convo.messages[i].documentText;
    }
  }
  return null;
}

function allDocumentsFromConversation(convo) {
  return convo.messages
    .filter(m => m.documentText && m.documentEnabled !== false)
    .map(m => ({
      name: m.documentName,
      text: m.documentText
    }));
}

function requirePremium(user) {
  return user.plan === "pro" || user.plan === "pro_plus";
}

function extractMemoryFromMessage(text) {
  const memories = {
    preferences: [],
    facts: [],
    style: null
  };

  const lower = text.toLowerCase();

  if (lower.includes("remember that")) {
    memories.facts.push(text);
  }

  if (lower.includes("i prefer") || lower.includes("from now on")) {
    memories.preferences.push(text);
  }

  if (lower.includes("always respond") || lower.includes("my writing style")) {
    memories.style = text;
  }

  return memories;
}

function generateTitleFromMessage(text) {
  return text
    .replace(/\n/g, " ")
    .slice(0, 40)
    .trim();
}

const chatLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 10, // max 10 chat requests per minute
  message: {
    error: "RATE_LIMIT",
    message: "You're sending messages too fast. Please slow down."
  }
});

const lastMessageTime = new Map(); // userId -> timestamp
const activeStreams = new Map(); // userId -> AbortController

// ---------------- AUTH ROUTES ----------------
app.post("/auth/register", async (req, res) => {
  const { email, password } = req.body;
  if (await User.findOne({ email })) return res.status(400).json({ error: "EXISTS" });
  const hash = await bcrypt.hash(password, 10);
  await User.create({ email, password: hash });
  res.json({ ok: true });
});

app.post("/auth/login", async (req, res) => {
  const user = await User.findOne({ email: req.body.email });
  if (!user || !(await bcrypt.compare(req.body.password, user.password)))
    return res.status(401).json({ error: "INVALID" });

  const token = jwt.sign({ id: user._id, email: user.email }, JWT_SECRET, {
    expiresIn: "2h"
  });

  res.json({ token, plan: user.plan, purpose: user.purpose });
});

// ---------------- USER ROUTES ----------------
app.get("/user/usage", auth, async (req, res) => {
  const user = await User.findById(req.user.id);
  resetDailyUsage(user);
  await user.save();

  const remaining = Math.max(0, 30 - user.dailyUsage.count);

  res.json({
    plan: user.plan,
    remaining,
    canWatchAd: user.dailyUsage.count >= 10 && user.dailyUsage.count < 30,
    isBlocked: user.dailyUsage.count >= 30
  });
});

app.post("/user/purpose", auth, async (req, res) => {
  await User.findByIdAndUpdate(req.user.id, { purpose: req.body.purpose });
  res.json({ ok: true });
});

app.get("/user/memory", auth, async (req, res) => {
  const user = await User.findById(req.user.id);

  res.json({
    preferences: user.memory.preferences || [],
    facts: user.memory.facts || [],
    style: user.memory.style || "default",
    lastUpdated: user.memory.lastUpdated
  });
});

app.post("/user/memory/delete", auth, async (req, res) => {
  const { type, value } = req.body;
  const user = await User.findById(req.user.id);

  if (!["preferences", "facts"].includes(type)) {
    return res.status(400).json({ error: "INVALID_TYPE" });
  }

  user.memory[type] = user.memory[type].filter(m => m !== value);
  user.memory.lastUpdated = new Date();

  await user.save();
  res.json({ ok: true });
});

app.post("/user/memory/clear", auth, async (req, res) => {
  const user = await User.findById(req.user.id);

  user.memory.preferences = [];
  user.memory.facts = [];
  user.memory.style = "default";
  user.memory.lastUpdated = new Date();

  await user.save();
  res.json({ ok: true });
});

app.post("/user/voice-setting", auth, async (req, res) => {
  const { enabled } = req.body;

  const user = await User.findById(req.user.id);
  user.memory.voice = enabled ? "alloy" : "off";
  await user.save();

  res.json({ ok: true, enabled });
});

app.get("/chat/search", auth, async (req, res) => {
  const { q } = req.query;
  if (!q) return res.json({ results: [] });

  const user = await User.findById(req.user.id);

  const results = [];

  user.conversations.forEach(convo => {
    convo.messages.forEach(msg => {
      if (
        msg.content &&
        msg.content.toLowerCase().includes(q.toLowerCase())
      ) {
        results.push({
          chatId: convo._id,
          title: convo.title,
          role: msg.role,
          snippet: msg.content.slice(0, 120)
        });
      }
    });
  });

  res.json({ results });
});

// ---------------- ADS ----------------
app.post("/ads/reward", auth, async (req, res) => {
  const user = await User.findById(req.user.id);
  user.dailyUsage.count = Math.max(0, user.dailyUsage.count - 5);
  await user.save();
  res.json({ ok: true });
});

// ---------------- CHAT ----------------
app.post("/chat/new", auth, async (req, res) => {
  const user = await User.findById(req.user.id);
  user.conversations.unshift({ title: "New chat", messages: [] });
  await user.save();
  res.json(user.conversations[0]);
});

app.post("/chat/rename", auth, async (req, res) => {
  const { chatId, title } = req.body;

  if (!title || !title.trim()) {
    return res.status(400).json({ error: "INVALID_TITLE" });
  }

  const user = await User.findById(req.user.id);
  const convo = user.conversations.id(chatId);

  if (!convo) {
    return res.status(404).json({ error: "CHAT_NOT_FOUND" });
  }

  convo.title = title.trim().slice(0, 60);
  await user.save();

  res.json({ ok: true, title: convo.title });
});

app.post("/chat/delete", auth, async (req, res) => {
  const { chatId } = req.body;

  const user = await User.findById(req.user.id);

  user.conversations = user.conversations.filter(
    c => c._id.toString() !== chatId
  );

  await user.save();

  res.json({ ok: true });
});

app.post("/chat/clear", auth, async (req, res) => {
  const { chatId } = req.body;

  const user = await User.findById(req.user.id);
  const convo = user.conversations.id(chatId);

  if (!convo) {
    return res.status(404).json({ error: "CHAT_NOT_FOUND" });
  }

  convo.messages = [];
  await user.save();

  res.json({ ok: true });
});

app.post("/chat/stream/:id", auth, chatLimiter, async (req, res) => {
  try {
        // 🔴 STEP 1: Abort any existing stream for this user
    if (activeStreams.has(req.user.id)) {
      activeStreams.get(req.user.id).abort();
      activeStreams.delete(req.user.id);
    }
        // 🟢 STEP 2: Create new AbortController for this stream
    const controller = new AbortController();
    activeStreams.set(req.user.id, controller);

    const user = await User.findById(req.user.id);
    resetDailyUsage(user);

const now = Date.now();
const last = lastMessageTime.get(req.user.id) || 0;

if (now - last < 500) {
  return res.status(429).json({
    error: "TOO_FAST",
    message: "Please wait a moment before sending another message."
  });
}

lastMessageTime.set(req.user.id, now);

    if (user.dailyUsage.count >= 30)
      return res.status(403).end();

    user.dailyUsage.count++;
    await user.save();

    const convo = user.conversations.id(req.params.id);
        // 🧠 STEP 19.1 — Auto title for new chats
    if (convo.title === "New chat") {
      convo.title = generateTitleFromMessage(req.body.message);
    }
    convo.messages.push({ role: "user", content: req.body.message });

    res.setHeader("Content-Type", "text/event-stream");

    const lastImage = lastImageFromConversation(convo);
    const documents = allDocumentsFromConversation(convo);

    let messages = [{ role: "system", content: systemPrompt(user) }];

    if (documents.length > 1) {
  const combinedDocs = documents.map(
    d => `📄 Document: ${d.name}\n${d.text}`
  ).join("\n\n");

  messages.push({
   role: "system",
   content: `
   You have access to the user's uploaded documents.

   STRICT RULES:
   - If you use information from a document, ALWAYS cite it.
   - Quote the exact sentence or paragraph used.
   - Mention the document name explicitly.
   - Do NOT invent citations.
   - If the answer is not in the documents, say so clearly.
   If multiple documents are available and the user's question is unclear,
   DO NOT answer immediately.

   Instead, ask a clarification question like:
   "Which document should I use? (list their names)"

   Only proceed once the user specifies the document.

   FORMAT:
   According to [Document Name]:
   "Exact quoted text here"

   DOCUMENTS:
   ${combinedDocs}
   `
  });
  
}

    if (lastImage) {
      messages.push({
        role: "user",
        content: [
          { type: "input_text", text: req.body.message },
          { type: "input_image", image_base64: lastImage }
        ]
      });
    } else {
      messages.push(...convo.messages);
    }

    const stream = await client.chat.completions.create({
      model: "gpt-4.1-mini",
      stream: true,
      messages,
      signal: controller.signal // 🧠 IMPORTANT
    });


    let full = "";

    try {
     for await (const chunk of stream) {
      const t = chunk.choices[0]?.delta?.content;
      if (t) {
       full += t;
       res.write(`data: ${t}\n\n`);
      }
     }
    } catch (e) {
      if (e.name === "AbortError") {
       console.log("🛑 Stream aborted");
       return;
      }
       throw e;
    }

      // Guard against empty response
    if (!full.trim()) {
      full = "I'm sorry — I couldn't generate a response. Please try again.";
    }


    convo.messages.push({ role: "assistant", content: full });

    // 🧠 STEP 19.5 — Automatic memory capture
    const memory = extractMemoryFromMessage(req.body.message);

    if (memory.preferences.length) {
     user.memory.preferences.push(...memory.preferences);
   }

    if (memory.facts.length) {
     user.memory.facts.push(...memory.facts);
   }

   if (memory.style) {
     user.memory.style = memory.style;
   }
    
   user.memory.preferences = user.memory.preferences.slice(-50);
   user.memory.facts = user.memory.facts.slice(-50);

   if (
    memory.preferences.length ||
    memory.facts.length ||
    memory.style
   ) {
    user.memory.lastUpdated = new Date();
   }

   await user.save();

    res.write("data: [DONE]\n\n");

    // 🧹 STEP 4: Cleanup stream controller
    activeStreams.delete(req.user.id);

    res.end();

  } catch (err) {
    console.error("CHAT ERROR:", err);

    // 🧹 Cleanup on error
    activeStreams.delete(req.user.id);

    res.end();
  }
});

// ---------------- VISION ----------------
app.post("/vision/analyze", auth, upload.single("image"), async (req, res) => {
  res.setTimeout(30000, () => {
  res.status(504).json({ error: "VISION_TIMEOUT" });
});
  try {
    const user = await User.findById(req.user.id);
    resetDailyUsage(user);

    if (user.dailyUsage.count >= 30)
      return res.status(403).json({ error: "LIMIT_REACHED" });

    user.dailyUsage.count++;
    await user.save();

    const imageBase64 = req.file.buffer.toString("base64");

    const response = await client.chat.completions.create({
     model: "gpt-4.1-mini",
     messages: [
      { role: "system", content: systemPrompt(user) },
      {
        role: "user",
        content: [
         {
          type: "text",
          text: req.body.question || "Describe this image."
         },
         {
          type: "image_url",
          image_url: `data:image/jpeg;base64,${imageBase64}`
         }
        ]
       }
      ]
    });

    const text = response.choices[0].message.content;

    const convo = user.conversations.id(req.body.chatId);
    if (convo) {
      convo.messages.push({
        role: "assistant",
        content: text,
        imageBase64
      });
      await user.save();
    }

    res.json({ text });

  } catch (err) {
    console.error("VISION ERROR:", err);
    res.status(500).json({ error: "VISION_FAILED" });
  }
});

// ---------------- DOCUMENT UPLOAD (STEP 18.3) ----------------
app.post("/document/upload", auth, upload.single("document"), async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    resetDailyUsage(user);

    if (user.dailyUsage.count >= 30)
      return res.status(403).json({ error: "LIMIT_REACHED" });

    user.dailyUsage.count++;
    await user.save();

    const convo = user.conversations.id(req.body.chatId);
    if (!convo) return res.status(400).json({ error: "INVALID_CHAT" });

    let text = "";

    if (req.file.mimetype === "application/pdf") {
      const parsed = await pdfParse(req.file.buffer);
      text = parsed.text;
    } else if (req.file.mimetype === "text/plain") {
      text = req.file.buffer.toString("utf-8");
    } else if (
      req.file.mimetype ===
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    ) {
      const result = await mammoth.extractRawText({ buffer: req.file.buffer });
      text = result.value;
    } else {
      return res.status(400).json({ error: "UNSUPPORTED_FILE" });
    }

    convo.messages.push({
     role: "system",
     content: `User uploaded document: ${req.file.originalname}`,
     documentText: text.slice(0, 12000),
     documentName: req.file.originalname,
     documentEnabled: true,
     uploadedAt: new Date()
    });



    await user.save();

    res.json({
      ok: true,
      preview: text.slice(0, 500)
    });

  } catch (err) {
    console.error("DOCUMENT ERROR:", err);
    res.status(500).json({ error: "DOCUMENT_FAILED" });
  }
});

// ---------------- DOCUMENT TOGGLE (STEP 18.5) ----------------
app.post("/document/toggle", auth, async (req, res) => {
  const { chatId, documentName, enabled } = req.body;

  const user = await User.findById(req.user.id);
  const convo = user.conversations.id(chatId);

  if (!convo) {
    return res.status(400).json({ error: "INVALID_CHAT" });
  }

  const doc = convo.messages.find(
    m => m.documentName === documentName
  );

  if (!doc) {
    return res.status(404).json({ error: "DOCUMENT_NOT_FOUND" });
  }

  doc.documentEnabled = enabled === true;
  await user.save();

  res.json({
    ok: true,
    documentName,
    enabled: doc.documentEnabled
  });
});

app.post("/document/create/word", auth, async (req, res) => {
  const user = await User.findById(req.user.id);

  if (!requirePremium(user)) {
    return res.status(403).json({
      error: "PREMIUM_REQUIRED",
      message: "Upgrade to Pro to export documents"
    });
  }

  const { title, content } = req.body;

  const doc = new Document({
    sections: [
      {
        children: [
          new Paragraph({ text: title, heading: "Heading1" }),
          new Paragraph(content)
        ]
      }
    ]
  });

  const buffer = await Packer.toBuffer(doc);

  res.setHeader(
    "Content-Type",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  );
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="${title}.docx"`
  );
  res.send(buffer);
});

app.post("/document/create/pdf", auth, async (req, res) => {
  const user = await User.findById(req.user.id);

  if (!requirePremium(user)) {
    return res.status(403).json({
      error: "PREMIUM_REQUIRED",
      message: "Upgrade to Pro to export documents"
    });
  }

  const { title, content } = req.body;

  const doc = new PDFDocument();
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${title}.pdf"`);

  doc.pipe(res);
  doc.fontSize(18).text(title, { underline: true });
  doc.moveDown();
  doc.fontSize(12).text(content);
  doc.end();
});

// ---------- VOICE: SPEECH → TEXT ----------
app.post("/voice/transcribe", auth, upload.single("audio"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "NO_AUDIO" });

  const tempPath = path.join(os.tmpdir(), `speech-${Date.now()}.wav`);

  try {
    fs.writeFileSync(tempPath, req.file.buffer);

    const transcription = await client.audio.transcriptions.create({
      file: fs.createReadStream(tempPath),
      model: "whisper-1"
    });

    fs.unlinkSync(tempPath);

    res.json({ text: transcription.text });

  } catch (err) {
    if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    console.error("VOICE ERROR:", err);
    res.status(500).json({ error: "TRANSCRIPTION_FAILED" });
  }
});

// ---------------- TEXT → VOICE ----------------
app.post("/voice/speak", auth, async (req, res) => {
  const user = await User.findById(req.user.id);

  // 🔕 TTS disabled
  if (user.memory.voice === "off") {
    return res.status(204).end();
  }

  const audio = await client.audio.speech.create({
    model: "gpt-4o-mini-tts",
    voice: user.memory.voice || "alloy",
    input: req.body.text
  });

  res.setHeader("Content-Type", "audio/mpeg");
  res.send(Buffer.from(await audio.arrayBuffer()));
});

app.post("/voice/stop", auth, (req, res) => {
  if (activeStreams.has(req.user.id)) {
    activeStreams.get(req.user.id).abort();
    activeStreams.delete(req.user.id);
  }
  res.json({ ok: true });
});

app.post("/payment/init", auth, async (req, res) => {
  const { plan } = req.body;

  const pricing = {
    pro: 3000,
    pro_plus: 5000
  };

  if (!pricing[plan]) {
    return res.status(400).json({ error: "INVALID_PLAN" });
  }

  const user = await User.findById(req.user.id);

  const response = await axios.post(
    "https://api.paystack.co/transaction/initialize",
    {
      email: user.email,
      amount: pricing[plan] * 100,
      metadata: {
        userId: user._id.toString(),
        plan
      }
    },
    {
      headers: {
        Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
        "Content-Type": "application/json"
      }
    }
  );

  res.json({
    authorization_url: response.data.data.authorization_url
  });
});

app.get("/payment/verify/:reference", async (req, res) => {
  const { reference } = req.params;

  const response = await axios.get(
    `https://api.paystack.co/transaction/verify/${reference}`,
    {
      headers: {
        Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`
      }
    }
  );

  const data = response.data.data;

  if (data.status !== "success") {
    return res.status(400).json({ error: "PAYMENT_FAILED" });
  }

  const user = await User.findById(data.metadata.userId);

  user.plan = data.metadata.plan;
  user.subscription = {
    provider: "paystack",
    reference,
    tier: data.metadata.plan,
    activatedAt: new Date()
  };

  await user.save();

  res.json({ ok: true });
});

app.post("/edge/context", auth, async (req, res) => {
  const user = await User.findById(req.user.id);
  resetDailyUsage(user);

  if (user.dailyUsage.count >= 30) {
    return res.status(403).json({ error: "LIMIT_REACHED" });
  }

  user.dailyUsage.count++;
  await user.save();

  const convo = user.conversations.at(0);

  res.json({
    systemPrompt: systemPrompt(user),
    messages: convo?.messages || []
  });
});

// ---------------- START ----------------
app.listen(PORT, () => {
  console.log(`🚀 Thinkora AI running → http://localhost:${PORT}`);
});
