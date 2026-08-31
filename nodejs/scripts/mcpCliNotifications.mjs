import { LoggingMessageNotificationSchema } from "@modelcontextprotocol/sdk/types.js";

const MAX_CLI_NOTIFICATION_CHARACTERS = 1_000;
const CREDENTIAL_LITERAL_RE = /\b(?:sk-[A-Za-z0-9_-]{10,}|hf_[A-Za-z0-9]{10,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;
const JWT_LITERAL_RE = /\b[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g;

function boundedLine(value) {
  return String(value ?? "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
    .replace(CREDENTIAL_LITERAL_RE, "[REDACTED_CREDENTIAL]")
    .replace(JWT_LITERAL_RE, "[REDACTED_JWT]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[REDACTED_EMAIL]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_CLI_NOTIFICATION_CHARACTERS);
}

function loggingData(value) {
  if (typeof value === "string") return boundedLine(value);
  try {
    return boundedLine(JSON.stringify(value));
  } catch {
    return "[unprintable MCP logging payload]";
  }
}

export function installMcpCliNotificationHandlers(client) {
  client.setNotificationHandler(LoggingMessageNotificationSchema, (notification) => {
    const level = boundedLine(notification.params.level || "info");
    process.stderr.write(`[mcp:${level}] ${loggingData(notification.params.data)}\n`);
  });

  return {
    onprogress: ({ progress, total, message }) => {
      const current = Number(progress);
      const maximum = total == null ? null : Number(total);
      const ratio = maximum && Number.isFinite(maximum) && maximum > 0
        ? ` (${((current / maximum) * 100).toFixed(1)}%)`
        : "";
      const units = maximum == null ? `${current}` : `${current}/${maximum}`;
      const detail = boundedLine(message);
      process.stderr.write(`[mcp:progress] ${units}${ratio}${detail ? ` ${detail}` : ""}\n`);
    },
    timeout: 660_000,
    resetTimeoutOnProgress: true,
    maxTotalTimeout: 3_600_000,
  };
}

export async function enableMcpInfoLogging(client) {
  if (client.getServerCapabilities()?.logging) {
    await client.setLoggingLevel("info");
  }
}
