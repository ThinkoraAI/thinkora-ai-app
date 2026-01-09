const OpenAI = require("openai");
const readline = require("readline");

const client = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY
});

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout
});

console.log("AI is ready 🤖 (type 'exit' to quit)");

async function askQuestion() {
  rl.question("You: ", async (question) => {

    if (question.toLowerCase() === "exit") {
      console.log("Goodbye 👋");
      rl.close();
      return;
    }

    try {
      const response = await client.chat.completions.create({
        model: "gpt-4.1-mini",
        messages: [{ role: "user", content: question }]
      });

      console.log("AI:", response.choices[0].message.content);
    } catch (error) {
      console.log("Error talking to AI:", error.message);
    }

    askQuestion();
  });
}

askQuestion();
