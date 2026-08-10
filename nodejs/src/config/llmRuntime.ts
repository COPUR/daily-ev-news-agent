export function resolveOllamaBaseUrl(args: {
  provider: string;
  ollamaBaseUrl?: string;
  localLlmBaseUrl?: string;
}): string {
  const explicit = String(args.ollamaBaseUrl || "").trim();
  if (explicit) return explicit;
  if (String(args.provider || "").trim().toLowerCase() !== "ollama") return "";
  return String(args.localLlmBaseUrl || "").trim();
}
