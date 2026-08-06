import fs from "node:fs";
import path from "node:path";

const projectRoot = path.resolve(import.meta.dirname, "..");
const distDirectory = path.join(projectRoot, "dist");

if (path.dirname(distDirectory) !== projectRoot || path.basename(distDirectory) !== "dist") {
  throw new Error(`Refusing to clean unexpected build directory: ${distDirectory}`);
}

fs.rmSync(distDirectory, { recursive: true, force: true });
