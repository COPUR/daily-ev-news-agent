export function normalizeXHandle(raw: string): string {
  const value = String(raw ?? "").trim();
  if (!value) return "";

  let handle = value.replace(/^@/, "");

  try {
    if (handle.includes("x.com/") || handle.includes("twitter.com/")) {
      const withProtocol = /^https?:\/\//i.test(handle) ? handle : `https://${handle}`;
      const url = new URL(withProtocol);
      const parts = url.pathname.split("/").filter(Boolean);
      if (parts.length > 0) {
        handle = parts[0];
      }
    }
  } catch {
    // ignore URL parsing failures and fall back to raw handle
  }

  handle = handle.replace(/[^A-Za-z0-9_]/g, "");
  return handle.toLowerCase();
}

