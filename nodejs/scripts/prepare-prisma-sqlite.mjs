#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";

const databaseUrl = process.env.DATABASE_URL || "file:./prisma/data/ev_news_node.db";
if (!databaseUrl.startsWith("file:")) {
  process.exit(0);
}

const pathReference = databaseUrl.slice("file:".length);
const databasePath = pathReference.startsWith("/")
  ? pathReference
  : path.resolve(process.cwd(), pathReference);

fs.mkdirSync(path.dirname(databasePath), { recursive: true });
fs.closeSync(fs.openSync(databasePath, "a", 0o600));
