import dns from "node:dns";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LLM_HTTP_MAX_RESPONSE_BYTES,
  OFFICIAL_HOSTED_LLM_BASE_URLS,
  authorizeHostedSdkEndpoint,
  authorizeLlmEndpoint,
  llmAxiosRequestConfig,
} from "../src/services/llmGateway/endpointPolicy.js";

const publicLookup = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]) as any;

describe("LLM endpoint egress policy", () => {
  it("keeps hosted SDKs on their exact trusted provider bases", () => {
    expect(authorizeHostedSdkEndpoint({ provider: "openai" })).toEqual({
      endpointUrl: OFFICIAL_HOSTED_LLM_BASE_URLS.openai,
      trust: "official",
    });
    expect(authorizeHostedSdkEndpoint({
      provider: "anthropic",
      requestedEndpointUrl: "https://api.anthropic.com/",
    })).toEqual({
      endpointUrl: OFFICIAL_HOSTED_LLM_BASE_URLS.anthropic,
      trust: "official",
    });
    expect(authorizeHostedSdkEndpoint({
      provider: "xai",
      configuredXaiBaseUrl: "https://api.x.ai/v1/",
      requestedEndpointUrl: "https://api.x.ai/v1",
    })).toEqual({
      endpointUrl: OFFICIAL_HOSTED_LLM_BASE_URLS.xai,
      trust: "configured-official",
    });
  });

  it("rejects caller-selected hosted endpoints and poisoned xAI configuration", () => {
    expect(() => authorizeHostedSdkEndpoint({
      provider: "openai",
      requestedEndpointUrl: "https://api.openai.attacker.example/v1",
    })).toThrow(/official provider origin/i);
    expect(() => authorizeHostedSdkEndpoint({
      provider: "anthropic",
      requestedEndpointUrl: "http://169.254.169.254/latest/meta-data",
    })).toThrow(/standard-port HTTPS/i);
    expect(() => authorizeHostedSdkEndpoint({
      provider: "xai",
      configuredXaiBaseUrl: "https://proxy.attacker.example/v1",
    })).toThrow(/official provider origin/i);
    expect(() => authorizeHostedSdkEndpoint({
      provider: "xai",
      configuredXaiBaseUrl: "https://api.x.ai/v1",
      requestedEndpointUrl: "https://api.x.ai/v1/alternate",
    })).toThrow(/caller-selected xai endpoints are not supported/i);
  });

  it("rejects URL credentials, private metadata targets, and unsafe provider schemes", async () => {
    await expect(authorizeLlmEndpoint({
      kind: "local",
      endpointUrl: "https://user:password@llm.example.test",
      lookup: publicLookup,
    })).rejects.toThrow(/credentials are not allowed/i);

    await expect(authorizeLlmEndpoint({
      kind: "local",
      endpointUrl: "https://169.254.169.254/latest/meta-data",
    })).rejects.toThrow(/metadata and link-local/i);

    await expect(authorizeLlmEndpoint({
      kind: "local",
      endpointUrl: "http://169.254.169.254/latest/meta-data",
      configuredEndpointUrls: ["http://169.254.169.254/latest/meta-data"],
      allowConfiguredPrivateNetwork: true,
    })).rejects.toThrow(/metadata and link-local/i);

    await expect(authorizeLlmEndpoint({
      kind: "huggingface",
      endpointUrl: "http://router.huggingface.co",
      lookup: publicLookup,
    })).rejects.toThrow(/must use HTTPS/i);
  });

  it("allows a private local-model destination only when its origin is configured", async () => {
    await expect(authorizeLlmEndpoint({
      kind: "local",
      endpointUrl: "http://192.168.3.52:1234",
    })).rejects.toThrow(/must use HTTPS/i);

    const configured = await authorizeLlmEndpoint({
      kind: "local",
      endpointUrl: "http://192.168.3.52:1234/v1",
      configuredEndpointUrls: ["http://192.168.3.52:1234/v1"],
      allowConfiguredPrivateNetwork: true,
    });

    expect(configured).toMatchObject({
      mayUseServerCredential: true,
      trust: "configured",
      pinnedAddress: { address: "192.168.3.52", family: 4 },
    });
  });

  it("pins configured private hosts and rejects DNS answers that pivot to metadata", async () => {
    const privateLookup = vi.fn(async () => [{ address: "192.168.3.52", family: 4 }]) as any;
    const access = await authorizeLlmEndpoint({
      kind: "local",
      endpointUrl: "http://lm.internal.test:1234/v1",
      configuredEndpointUrls: ["http://lm.internal.test:1234/v1"],
      allowConfiguredPrivateNetwork: true,
      lookup: privateLookup,
    });
    expect(access.pinnedAddress).toEqual({ address: "192.168.3.52", family: 4 });

    const metadataLookup = vi.fn(async () => [{ address: "169.254.169.254", family: 4 }]) as any;
    await expect(authorizeLlmEndpoint({
      kind: "local",
      endpointUrl: "http://lm.internal.test:1234/v1",
      configuredEndpointUrls: ["http://lm.internal.test:1234/v1"],
      allowConfiguredPrivateNetwork: true,
      lookup: metadataLookup,
    })).rejects.toThrow(/forbidden reserved or metadata network/i);

    const mappedMetadataLookup = vi.fn(async () => [{ address: "::ffff:a9fe:a9fe", family: 6 }]) as any;
    await expect(authorizeLlmEndpoint({
      kind: "local",
      endpointUrl: "http://lm.internal.test:1234/v1",
      configuredEndpointUrls: ["http://lm.internal.test:1234/v1"],
      allowConfiguredPrivateNetwork: true,
      lookup: mappedMetadataLookup,
    })).rejects.toThrow(/forbidden reserved or metadata network/i);
  });

  it("rejects bracketed mapped-IPv6 metadata literals for configured local endpoints", async () => {
    await expect(authorizeLlmEndpoint({
      kind: "local",
      endpointUrl: "http://[::ffff:a9fe:a9fe]:1234/v1",
      configuredEndpointUrls: ["http://[::ffff:a9fe:a9fe]:1234/v1"],
      allowConfiguredPrivateNetwork: true,
    })).rejects.toThrow(/metadata|forbidden reserved/i);
  });

  it("pins caller-selected public destinations without trusting them for server credentials", async () => {
    const access = await authorizeLlmEndpoint({
      kind: "local",
      endpointUrl: "https://llm.example.test/v1",
      configuredEndpointUrls: ["http://127.0.0.1:11434"],
      lookup: publicLookup,
    });
    const config = llmAxiosRequestConfig({ access, timeoutMs: 1_500 });

    expect(access).toMatchObject({
      mayUseServerCredential: false,
      trust: "caller-public",
      pinnedAddress: { address: "93.184.216.34", family: 4 },
    });
    expect(config).toMatchObject({
      timeout: 1_500,
      maxRedirects: 0,
      maxContentLength: LLM_HTTP_MAX_RESPONSE_BYTES,
      maxBodyLength: LLM_HTTP_MAX_RESPONSE_BYTES,
      proxy: false,
    });
    expect(config.httpsAgent).toBeTruthy();
  });
});

describe("LLM provider credential scoping", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("SKIP_DOTENV_LOAD", "true");
    vi.stubEnv("LOCAL_LLM_BASE_URL", "http://127.0.0.1:11434");
    vi.stubEnv("OLLAMA_BASE_URL", "http://127.0.0.1:11434");
    vi.stubEnv("LOCAL_LLM_API_KEY", "server-local-secret");
    vi.stubEnv("LOCAL_LLM_MODEL", "test-model");
    vi.stubEnv("LOCAL_LLM_TIMEOUT_SECONDS", "15");
    vi.spyOn(dns.promises, "lookup").mockImplementation(publicLookup);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("does not forward the server local-model key to a caller-selected public origin", async () => {
    const post = vi.spyOn(axios, "post").mockResolvedValueOnce({
      data: { choices: [{ message: { content: "safe response" } }] },
    } as any);
    const { localChatCompletion } = await import("../src/services/localLlm.js");

    await localChatCompletion({
      endpointUrl: "https://caller-llm.example.test/v1",
      messages: [{ role: "user", content: "Summarize this EV article." }],
    });

    const config = post.mock.calls[0]?.[2] as Record<string, any>;
    expect(config.headers).toEqual({ "Content-Type": "application/json" });
    expect(config.maxRedirects).toBe(0);
    expect(config.maxContentLength).toBe(LLM_HTTP_MAX_RESPONSE_BYTES);
  });

  it("may use the server local-model key only for the configured private endpoint", async () => {
    const post = vi.spyOn(axios, "post").mockResolvedValueOnce({
      data: { message: { content: "configured response" } },
    } as any);
    const { localChatCompletion } = await import("../src/services/localLlm.js");

    await localChatCompletion({
      endpointUrl: "http://127.0.0.1:11434",
      messages: [{ role: "user", content: "Summarize this EV article." }],
    });

    const config = post.mock.calls[0]?.[2] as Record<string, any>;
    expect(config.headers.Authorization).toBe("Bearer server-local-secret");
    expect(config.maxRedirects).toBe(0);
  });

  it("does not forward the server Hugging Face key to an arbitrary public endpoint", async () => {
    const post = vi.spyOn(axios, "post").mockResolvedValueOnce({
      data: { choices: [{ message: { content: "custom endpoint response" } }] },
    } as any);
    const { runHuggingFacePrompt } = await import("../src/services/huggingface.js");

    await runHuggingFacePrompt({
      serverApiKey: "hf_server_secret",
      modelId: "organization/model",
      prompt: "Translate this EV article.",
      endpointUrl: "https://caller-hf.example.test/v1",
      timeoutMs: 1_500,
    });

    const config = post.mock.calls[0]?.[2] as Record<string, any>;
    expect(config.headers).toEqual({ "Content-Type": "application/json" });
    expect(config.maxRedirects).toBe(0);
  });
});
