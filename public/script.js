const chat = document.getElementById("chat");
const question = document.getElementById("question");
const usageBadge = document.getElementById("usageBadge");
const upgradeBanner = document.getElementById("upgradeBanner");
const micBtn = document.getElementById("micBtn");

let currentChatId = null;

// ---------- VOICE ----------
let mediaRecorder;
let audioChunks = [];

// ---------- CONTINUOUS MODE ----------
let continuousMode = true;
let aiSpeaking = false;
let autoRestartMic = false;
let recording = false;
let aiBusy = false;
let voiceEnabled = localStorage.getItem("voiceEnabled") !== "false";

// ---------- HELPERS ----------
function headers() {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${localStorage.getItem("authToken")}`
  };
}

function renderMarkdown(text) {
  return marked.parse(text, { breaks: true, gfm: true });
}

function addMessage(text, role) {
  const div = document.createElement("div");
  div.className = `message ${role}`;
  div.innerHTML = role === "ai" ? renderMarkdown(text) : text;
  chat.appendChild(div);
  chat.scrollTop = chat.scrollHeight;
}

function toggleVoice(enabled) {
  voiceEnabled = enabled;
  localStorage.setItem("voiceEnabled", enabled);
}

// ---------- AUTO GROW ----------
question.addEventListener("input", () => {
  question.style.height = "auto";
  question.style.height = question.scrollHeight + "px";
  autoRestartMic = false;
});

// ---------- USAGE ----------
async function refreshUsage() {
  const res = await fetch("/user/usage", { headers: headers() });
  const data = await res.json();

  if (data.plan !== "free") {
    usageBadge.textContent =
      data.plan === "pro_plus" ? "Pro Plus Plan" : "Pro Plan";
    upgradeBanner.classList.add("hidden");
    return;
  }

  if (data.isBlocked) {
    usageBadge.textContent = "🚫 Daily limit reached";
    upgradeBanner.classList.remove("hidden");
    return;
  }

  usageBadge.textContent = `Free · ${data.remaining} messages left`;
  upgradeBanner.classList.toggle(
    "hidden",
    !(data.remaining <= 5 || data.canWatchAd)
  );
}

// ---------- CHAT ----------
async function sendMessage() {
  if (aiBusy) return;

  const text = question.value.trim();
  if (!text || !currentChatId) return;

  aiBusy = true;
  addMessage(text, "user");
  question.value = "";

  const aiDiv = document.createElement("div");
  aiDiv.className = "message ai";
  aiDiv.textContent = "";
  chat.appendChild(aiDiv);

  let response;

  try {
    // 🔥 EDGE STREAM (PRIMARY)
    response = await fetch("/api/chat/edge-stream", {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        systemPrompt: "You are Thinkora, a helpful AI assistant.",
        messages: [
          { role: "user", content: text }
        ]
      })
    });
  } catch (err) {
    console.warn("⚠️ Edge failed, falling back to server...");
  }

  // 🔁 FALLBACK TO EXPRESS
  if (!response || !response.body) {
    response = await fetch(`/chat/stream/${currentChatId}`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ message: text })
    });
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let full = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;

    decoder.decode(value).split("\n").forEach(line => {
      if (line.startsWith("data: ")) {
        const t = line.replace("data: ", "");
        if (t !== "[DONE]") {
          full += t;
          aiDiv.innerHTML = renderMarkdown(full);
        }
      }
    });
  }

  playVoice(full);
  refreshUsage();
}

const imageInput = document.getElementById("imageInput");

// ---------- IMAGE PICK ----------
function selectImage() {
  imageInput.click();
}

imageInput.addEventListener("change", async () => {
  if (!imageInput.files.length || aiBusy) return;

  aiBusy = true;
  const file = imageInput.files[0];

  const img = document.createElement("img");
  img.src = URL.createObjectURL(file);
  img.className = "chat-image";
  chat.appendChild(img);
  chat.scrollTop = chat.scrollHeight;

  const aiDiv = document.createElement("div");
  aiDiv.className = "message ai";
  aiDiv.textContent = "Analyzing image…";
  chat.appendChild(aiDiv);

  const formData = new FormData();
  formData.append("image", file);
  formData.append("chatId", currentChatId);
  formData.append("question", question.value || "");

  question.value = "";

  const res = await fetch("/vision/analyze", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${localStorage.getItem("authToken")}`
    },
    body: formData
  });

  const data = await res.json();
  aiDiv.innerHTML = renderMarkdown(data.text);

  playVoice(data.text);
  refreshUsage();
});

// ---------- STEP 25.1 — INSTANT AI INTERRUPT ----------
async function interruptAI() {
  await fetch("/voice/stop", {
    method: "POST",
    headers: headers()
  });

  speechSynthesis.cancel();
  aiSpeaking = false;
  aiBusy = false;
}

// ---------- VOICE RECORD ----------
async function startRecording() {
  if (recording || aiSpeaking || aiBusy) return;
  if (question.value.trim()) return;

  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  mediaRecorder = new MediaRecorder(stream, { mimeType: "audio/webm" });

  audioChunks = [];
  recording = true;

  mediaRecorder.ondataavailable = e => audioChunks.push(e.data);
  mediaRecorder.start();
  micBtn.textContent = "🔴";
}

async function stopRecording() {
  if (!mediaRecorder || !recording) return;

  recording = false;
  micBtn.textContent = "🎤";
  mediaRecorder.stop();

  mediaRecorder.onstop = async () => {
    if (!audioChunks.length) return;
    autoRestartMic = true;
    sendAudio(await convertToWav(new Blob(audioChunks)));
  };
}

micBtn.addEventListener("mousedown", async () => {
  await interruptAI();
  startRecording();
});

micBtn.addEventListener("mouseup", stopRecording);

micBtn.addEventListener("touchstart", async e => {
  e.preventDefault();
  await interruptAI();
  startRecording();
});

micBtn.addEventListener("touchend", e => {
  e.preventDefault();
  stopRecording();
});

// ---------- WEBM → WAV ----------
async function convertToWav(blob) {
  const ctx = new AudioContext();
  const buffer = await ctx.decodeAudioData(await blob.arrayBuffer());
  const len = buffer.length * buffer.numberOfChannels * 2;
  const view = new DataView(new ArrayBuffer(44 + len));

  const write = (o, s) => [...s].forEach((c, i) =>
    view.setUint8(o + i, c.charCodeAt(0))
  );

  write(0, "RIFF");
  view.setUint32(4, 36 + len, true);
  write(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, buffer.numberOfChannels, true);
  view.setUint32(24, buffer.sampleRate, true);
  view.setUint32(28, buffer.sampleRate * 2, true);
  view.setUint16(32, buffer.numberOfChannels * 2, true);
  view.setUint16(34, 16, true);
  write(36, "data");
  view.setUint32(40, len, true);

  let offset = 44;
  for (let i = 0; i < buffer.length; i++) {
    for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
      view.setInt16(offset, buffer.getChannelData(ch)[i] * 0x7fff, true);
      offset += 2;
    }
  }

  return new Blob([view], { type: "audio/wav" });
}

// ---------- VOICE → TEXT ----------
async function sendAudio(blob) {
  const formData = new FormData();
  formData.append("audio", blob, "voice.wav");

  const res = await fetch("/voice/transcribe", {
    method: "POST",
    headers: { Authorization: `Bearer ${localStorage.getItem("authToken")}` },
    body: formData
  });

  const data = await res.json();
  if (!data.text) return;

  question.value = data.text;
  sendMessage();
}

// ---------- TEXT → VOICE ----------
async function playVoice(text) {
  if (!text || !voiceEnabled) {
    aiBusy = false;
    return;
  }

  aiSpeaking = true;

  const res = await fetch("/voice/speak", {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ text })
  });

  const audio = new Audio(URL.createObjectURL(await res.blob()));

  audio.onended = () => {
    aiSpeaking = false;
    aiBusy = false;

    if (continuousMode && autoRestartMic && voiceEnabled) {
      autoRestartMic = false;
      setTimeout(startRecording, 120);
    }
  };

  audio.play();
}

// ---------- ADS ----------
async function watchAd() {
  alert("🎥 Ad watched!");
  await fetch("/ads/reward", { method: "POST", headers: headers() });
  addMessage("✅ You earned +5 messages!", "ai");
  refreshUsage();
}

// ---------- UPGRADE ----------
function goPro(tier = "pro") {
  const amount = tier === "pro_plus" ? 99900 : 59900;

  PaystackPop.setup({
    key: "pk_test_xxxxxxxxxxxxx",
    email: "user@example.com",
    amount,
    currency: "USD",
    callback: async res => {
      await fetch("/billing/verify", {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({ reference: res.reference, tier })
      });
      location.reload();
    }
  }).openIframe();
}

// ---------- INIT ----------
async function init() {
  await refreshUsage();
  const res = await fetch("/chat/new", { method: "POST", headers: headers() });
  currentChatId = (await res.json())._id;

  const toggle = document.getElementById("voiceToggle");
  if (toggle) {
    toggle.checked = voiceEnabled;
    toggle.addEventListener("change", async e => {
      toggleVoice(e.target.checked);
      await fetch("/user/voice-setting", {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({ enabled: e.target.checked })
      });
    });
  }
}

init();
