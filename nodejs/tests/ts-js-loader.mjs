import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith(".js") && context.parentURL) {
    try {
      const asTs = fileURLToPath(new URL(specifier.replace(/\.js$/, ".ts"), context.parentURL));
      if (existsSync(asTs)) return { url: pathToFileURL(asTs).href, shortCircuit: true };
    } catch {}
  }
  return nextResolve(specifier, context);
}
