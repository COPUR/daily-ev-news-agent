#!/usr/bin/env node
import http from "node:http";

const host = process.env.MOCK_LLM_HOST || "0.0.0.0";
const port = Number(process.env.MOCK_LLM_PORT || "8081");

function sendJson(res, status, payload) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
  });
}

function fullUserPrompt(messages) {
  if (!Array.isArray(messages)) return "";
  return messages
    .map((item) => (typeof item?.content === "string" ? item.content : ""))
    .join("\n")
    .trim();
}

function extractCitationTokens(text) {
  const matches = String(text || "").toUpperCase().match(/\[(A\d+)\]/g) ?? [];
  return [...new Set(matches.map((token) => token.replace(/[[\]]/g, "")))];
}

function buildDeterministicResponse(prompt, body) {
  const citations = extractCitationTokens(prompt);
  const expectsJson = body?.format === "json" || /output\s+(?:only\s+)?strict\s+json|return\s+only\s+strict\s+json/i.test(prompt);
  const isXPostTask = /\{\s*"text"\s*:\s*"\.\.\."\s*\}/i.test(prompt) || /\bPremium X\b/i.test(prompt);
  const isVariantTask = /\bkeys\b[^.\n]*\btitle\b[^.\n]*\bsummary\b/i.test(prompt);
  const isNewsletterRefine = /\bheadline\b/i.test(prompt) && /\bcontent_markdown\b/i.test(prompt) && /\bcontent_text\b/i.test(prompt);

  if (expectsJson && isXPostTask) {
    return JSON.stringify({
      text: "Elektrikli arac sektorunde guncel teknik gelisme kaynak haber verileriyle ozetlendi. #EV",
    });
  }

  if (expectsJson && isNewsletterRefine) {
    const citationList = citations.length ? citations : ["A1"];
    const lines = citationList.map((id) => `- [${id}] Elektrikli arac gelismesi [${id}] kaynak atfi ile ozetlendi.`);
    const markdown = `# Gunluk Elektrikli Arac Bulteni\n\n${lines.join("\n")}`;
    const text = `Gunluk Elektrikli Arac Bulteni\n\n${lines.join("\n")}`;
    return JSON.stringify({
      headline: "Gunluk Elektrikli Arac Bulteni",
      content_markdown: markdown,
      content_text: text,
    });
  }

  if (expectsJson && isVariantTask) {
    return JSON.stringify({
      title: "Elektrikli arac sektorunde guncel gelisme",
      summary: "Yerel model ozeti kaynak metne sadik kalarak hazirlandi.",
    });
  }

  const citationSuffix = citations.length ? ` ${citations.map((id) => `[${id}]`).join(" ")}` : "";
  return `mock-response: ${prompt.slice(0, 200)}${citationSuffix}`;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${host}:${port}`);

  if (req.method === "GET" && url.pathname === "/health") {
    return sendJson(res, 200, { status: "ok", service: "mock-local-llm" });
  }

  if (req.method === "GET" && url.pathname === "/v1/models") {
    return sendJson(res, 200, {
      object: "list",
      data: [{ id: "local-model", object: "model", created: Math.floor(Date.now() / 1000) }],
    });
  }

  if (req.method === "GET" && url.pathname === "/api/tags") {
    return sendJson(res, 200, { models: [{ name: "local-model" }] });
  }

  if (req.method === "POST" && (url.pathname === "/v1/chat/completions" || url.pathname === "/api/chat")) {
    const body = await readJsonBody(req);
    const prompt = fullUserPrompt(body?.messages) || "mock-response";
    const responseText = buildDeterministicResponse(prompt, body);

    if (url.pathname === "/api/chat") {
      return sendJson(res, 200, {
        model: body?.model || "local-model",
        created_at: new Date().toISOString(),
        message: { role: "assistant", content: responseText },
        done: true,
      });
    }

    return sendJson(res, 200, {
      id: `chatcmpl-mock-${Date.now()}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: body?.model || "local-model",
      choices: [{ index: 0, message: { role: "assistant", content: responseText }, finish_reason: "stop" }],
      usage: { prompt_tokens: 20, completion_tokens: 12, total_tokens: 32 },
    });
  }

  return sendJson(res, 404, { error: "not_found", path: url.pathname });
});

server.listen(port, host, () => {
  process.stdout.write(`[mock-local-llm] listening on http://${host}:${port}\n`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
