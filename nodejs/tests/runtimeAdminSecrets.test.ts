import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../src/config/env.js";
import { RuntimeSecretModel } from "../src/infrastructure/mongodb/models.js";
import {
  listConfig,
  listSecrets,
  migrateLegacyPlaintextRabbitMqSecret,
} from "../src/services/runtimeAdmin.js";

const originalRuntimeConfigFile = env.RUNTIME_CONFIG_FILE;
const originalRabbitMqUrl = process.env.RABBITMQ_URL;
const originalMasterKey = process.env.RUNTIME_SECRETS_MASTER_KEY;
const originalWritable = process.env.RUNTIME_CONFIG_WRITABLE;
const temporaryDirectories: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  (env as Record<string, unknown>).RUNTIME_CONFIG_FILE = originalRuntimeConfigFile;
  if (originalRabbitMqUrl == null) delete process.env.RABBITMQ_URL;
  else process.env.RABBITMQ_URL = originalRabbitMqUrl;
  if (originalMasterKey == null) delete process.env.RUNTIME_SECRETS_MASTER_KEY;
  else process.env.RUNTIME_SECRETS_MASTER_KEY = originalMasterKey;
  if (originalWritable == null) delete process.env.RUNTIME_CONFIG_WRITABLE;
  else process.env.RUNTIME_CONFIG_WRITABLE = originalWritable;
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function runtimeFile(contents: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "daily-ev-runtime-secret-"));
  temporaryDirectories.push(directory);
  const file = path.join(directory, "runtime.env");
  fs.writeFileSync(file, contents, "utf8");
  (env as Record<string, unknown>).RUNTIME_CONFIG_FILE = file;
  return file;
}

describe("runtime admin secret classification", () => {
  it("never returns RABBITMQ_URL through the lower-privilege config catalogue", async () => {
    const brokerUrl = "amqps://operator:sensitive-password@broker.example.test/vhost";
    process.env.RABBITMQ_URL = brokerUrl;
    vi.spyOn(RuntimeSecretModel, "find").mockReturnValue({
      lean: vi.fn(async () => []),
    } as any);

    expect(listConfig().map((item) => item.key)).not.toContain("RABBITMQ_URL");
    const brokerSecret = (await listSecrets()).find((item) => item.key === "RABBITMQ_URL");
    expect(brokerSecret).toMatchObject({ configured: true });
    expect(brokerSecret?.maskedPreview).not.toContain("sensitive-password");
  });

  it("moves a credential-bearing legacy broker URL into encrypted storage and strips the file", async () => {
    const brokerUrl = "amqps://operator:sensitive-password@broker.example.test/vhost";
    const file = runtimeFile(`LOG_LEVEL=info\nRABBITMQ_URL=${brokerUrl}\n`);
    process.env.RUNTIME_CONFIG_WRITABLE = "true";
    process.env.RUNTIME_SECRETS_MASTER_KEY = "test-master-key-with-at-least-32-bytes";
    const findOne = vi.spyOn(RuntimeSecretModel, "findOne").mockReturnValue({
      lean: vi.fn(async () => null),
    } as any);
    const updateOne = vi.spyOn(RuntimeSecretModel, "updateOne").mockResolvedValue({ acknowledged: true } as any);

    await expect(migrateLegacyPlaintextRabbitMqSecret()).resolves.toEqual({ migrated: true, stripped: true });
    expect(findOne).toHaveBeenCalledWith({ _id: "RABBITMQ_URL" });
    expect(updateOne).toHaveBeenCalledWith(
      { _id: "RABBITMQ_URL" },
      { $set: expect.objectContaining({ encryptedValue: expect.stringMatching(/^v1\./) }) },
      { upsert: true },
    );
    expect(JSON.stringify(updateOne.mock.calls)).not.toContain("sensitive-password");
    expect(fs.readFileSync(file, "utf8")).toBe("LOG_LEVEL=info\n");
  });

  it("fails closed instead of retaining credential-bearing plaintext in a read-only production file", async () => {
    const brokerUrl = "amqps://operator:sensitive-password@broker.example.test/vhost";
    const file = runtimeFile(`RABBITMQ_URL=${brokerUrl}\n`);
    process.env.RUNTIME_CONFIG_WRITABLE = "false";

    await expect(migrateLegacyPlaintextRabbitMqSecret()).rejects.toThrow(/read-only runtime config/i);
    expect(fs.readFileSync(file, "utf8")).toContain("RABBITMQ_URL=");
  });
});
