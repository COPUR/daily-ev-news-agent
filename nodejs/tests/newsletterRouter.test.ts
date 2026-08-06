import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createNewsletterRouter } from "../src/routes/newsletter.js";

const { newsletterServiceFactoryMock, newsPublishingServiceFactoryMock } = vi.hoisted(() => ({
  newsletterServiceFactoryMock: vi.fn(),
  newsPublishingServiceFactoryMock: vi.fn(),
}));

vi.mock("../src/services/newsletter/index.js", () => ({
  newsletterService: newsletterServiceFactoryMock,
}));

vi.mock("../src/services/newsPublishing/index.js", () => ({
  newsPublishingService: newsPublishingServiceFactoryMock,
}));

function createNewsletterServiceMock() {
  return {
    latestDocument: vi.fn(async () => null),
    listDocuments: vi.fn(async () => ({ items: [], total: 0 })),
    getDocument: vi.fn(async () => null),
    listVersions: vi.fn(async () => ({ items: [], total: 0 })),
    saveDraft: vi.fn(async () => ({})),
    refineWithChatbot: vi.fn(async () => ({})),
    approveConvertToTurkish: vi.fn(async () => ({
      document: { id: "doc-1" },
      turkishNews: { language: "tr", processed: 0, upserted: 0, errors: [] },
    })),
    authorize: vi.fn(async () => ({})),
    postDocumentToX: vi.fn(async () => ({})),
    approveNewsItem: vi.fn(async () => ({})),
    markManualPosted: vi.fn(async () => ({})),
    markDeleted: vi.fn(async () => ({})),
    rollbackToVersion: vi.fn(async () => ({})),
  };
}

describe("newsletter router", () => {
  const articleId = "00000000000000000000002a";

  beforeEach(() => {
    newsletterServiceFactoryMock.mockReset();
    newsPublishingServiceFactoryMock.mockReset();
    newsPublishingServiceFactoryMock.mockReturnValue({
      publishApprovedNews: vi.fn(async () => ({})),
      listPostedNews: vi.fn(async () => ({ items: [], total: 0 })),
    });
  });

  it("approves and publishes one newsletter news item", async () => {
    const service = createNewsletterServiceMock();
    newsletterServiceFactoryMock.mockReturnValue(service);
    const publisher = {
      publishApprovedNews: vi.fn(async () => ({ item: { id: "posted-42", status: "posted" }, alreadyPosted: false })),
      listPostedNews: vi.fn(async () => ({ items: [], total: 0 })),
    };
    newsPublishingServiceFactoryMock.mockReturnValue(publisher);
    const app = express();
    app.use(express.json());
    app.use(createNewsletterRouter({ markSourcesFetchedForRun: async () => {} }));

    const approval = await request(app).post(`/newsletter/documents/doc-1/news/${articleId}/approval`).send({
      collectionId: "collection-1",
      approved: true,
    });
    const publish = await request(app).post(`/newsletter/documents/doc-1/news/${articleId}/post-to-x`).send({
      collectionId: "collection-1",
      language: "en",
    });

    expect(approval.status).toBe(200);
    expect(service.approveNewsItem).toHaveBeenCalledWith(expect.objectContaining({ articleId, approved: true }));
    expect(publish.status).toBe(200);
    expect(publisher.publishApprovedNews).toHaveBeenCalledWith({
      documentId: "doc-1",
      collectionId: "collection-1",
      articleId,
      language: "en",
    });
  });

  it("dispatches approve-convert through application service and marks sources fetched", async () => {
    const service = createNewsletterServiceMock();
    service.approveConvertToTurkish.mockImplementation(async (args: any) => {
      await args.onRunCompleted?.("run-approve");
      return {
        document: { id: args.documentId },
        turkishNews: { language: "tr", processed: 1, upserted: 1, errors: [] },
      };
    });
    newsletterServiceFactoryMock.mockReturnValue(service);

    const markSourcesFetchedForRun = vi.fn(async () => {});
    const app = express();
    app.use(express.json());
    app.use(createNewsletterRouter({ markSourcesFetchedForRun }));

    const response = await request(app).post("/newsletter/documents/doc-99/approve-convert-tr").send({
      collectionId: "collection-1",
      tone: "playful",
      contextLevel: "standard",
    });

    expect(response.status).toBe(200);
    expect(service.approveConvertToTurkish).toHaveBeenCalledWith(
      expect.objectContaining({
        documentId: "doc-99",
        collectionId: "collection-1",
        note: "approve_convert_tr",
      }),
    );
    expect(markSourcesFetchedForRun).toHaveBeenCalledWith("run-approve", "approve_convert_tr");
  });

  it("returns 400 when approve-convert service validation fails", async () => {
    const service = createNewsletterServiceMock();
    service.approveConvertToTurkish.mockRejectedValue(new Error("collectionId is required"));
    newsletterServiceFactoryMock.mockReturnValue(service);

    const app = express();
    app.use(express.json());
    app.use(createNewsletterRouter({ markSourcesFetchedForRun: async () => {} }));

    const response = await request(app).post("/newsletter/documents/doc-99/approve-convert-tr").send({});
    expect(response.status).toBe(400);
    expect(response.body.detail).toContain("collectionId is required");
  });

  it("marks sources fetched after authorize when pipeline_run_id exists", async () => {
    const service = createNewsletterServiceMock();
    service.authorize.mockResolvedValue({ pipeline_run_id: "run-authorize" });
    newsletterServiceFactoryMock.mockReturnValue(service);

    const markSourcesFetchedForRun = vi.fn(async () => {});
    const app = express();
    app.use(express.json());
    app.use(createNewsletterRouter({ markSourcesFetchedForRun }));

    const response = await request(app).post("/newsletter/documents/doc-42/authorize").send({
      note: "ok",
      collectionId: "collection-9",
      language: "en",
    });

    expect(response.status).toBe(200);
    expect(service.authorize).toHaveBeenCalledWith("doc-42", "ok", {
      collectionId: "collection-9",
      language: "en",
    });
    expect(markSourcesFetchedForRun).toHaveBeenCalledWith("run-authorize", "authorize");
  });
});
