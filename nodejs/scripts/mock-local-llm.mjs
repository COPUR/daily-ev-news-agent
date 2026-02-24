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

function firstUserContent(messages) {
  if (!Array.isArray(messages)) return "";
  const joined = messages
    .map((item) => (typeof item?.content === "string" ? item.content : ""))
    .join(" ")
    .trim();
  return joined.slice(0, 200);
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
    const content = firstUserContent(body?.messages) || "mock-response";
    const responseText = `mock-response: ${content}`;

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
