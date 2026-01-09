export const config = {
  runtime: "edge"
};

// 🔥 STEP 28.1 — EDGE CACHE
const edgeCache = new Map();

export default async function handler(req) {
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  // 1️⃣ Read auth token
  const auth = req.headers.get("authorization");
  if (!auth) {
    return new Response("Unauthorized", { status: 401 });
  }

  // 🔑 Build cache key
  const body = await req.json();
  const cacheKey = auth + JSON.stringify(body);

  // ⚡ CACHE HIT
  if (edgeCache.has(cacheKey)) {
    return new Response(edgeCache.get(cacheKey), {
      headers: {
        "Content-Type": "text/event-stream",
        "X-Edge-Cache": "HIT"
      }
    });
  }

  // 2️⃣ Forward token to Express to verify & fetch context
  const contextRes = await fetch(
    `${process.env.MAIN_SERVER_URL}/edge/context`,
    {
      method: "POST",
      headers: {
        "Authorization": auth,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    }
  );

  if (!contextRes.ok) {
    return new Response("Unauthorized", { status: 401 });
  }

  const { systemPrompt, messages } = await contextRes.json();

  // 3️⃣ Call OpenAI with verified context
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${process.env.OPENAI_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: "gpt-4.1-mini",
      stream: true,
      messages: [
        { role: "system", content: systemPrompt },
        ...messages
      ]
    })
  });

  let cachedText = "";

  const reader = response.body.getReader();
  const cachedStream = new ReadableStream({
    async start(controller) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        cachedText += new TextDecoder().decode(value);
        controller.enqueue(value);
      }

      // 💾 Store short responses for 30s
      if (cachedText.length < 1000) {
        edgeCache.set(cacheKey, cachedText);
        setTimeout(() => edgeCache.delete(cacheKey), 30_000);
      }

      controller.close();
    }
  });

  return new Response(cachedStream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive"
    }
  });
}
