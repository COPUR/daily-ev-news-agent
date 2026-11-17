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
    findPublishingContextForArticle: vi.fn(async () => null),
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
      prepareNewsForApproval: vi.fn(async () => ({})),
      approveAndPublishNews: vi.fn(async () => ({})),
      listPostedNews: vi.fn(async () => ({ items: [], total: 0 })),
    });
  });

  it("prepares an exact X draft before dispatching the separate HITL publish command", async () => {
    const service = createNewsletterServiceMock();
    newsletterServiceFactoryMock.mockReturnValue(service);
    const authorizeHitlPublish = vi.fn(async () => {});
    const publisher = {
      publishApprovedNews: vi.fn(async () => ({})),
      prepareNewsForApproval: vi.fn(async () => ({
        preview: { item: { id: "posted-42", contentHash: "hash-42", status: "pending_approval" } },
      })),
      approveAndPublishNews: vi.fn(async () => ({
        humanApproval: { actor: "local-operator", account: "ev_news_editorial" },
        publication: { item: { id: "posted-42", status: "posted" }, alreadyPosted: false },
      })),
      listPostedNews: vi.fn(async () => ({ items: [], total: 0 })),
    };
    newsPublishingServiceFactoryMock.mockReturnValue(publisher);
    const app = express();
    app.use(express.json());
    app.use(createNewsletterRouter({
      markSourcesFetchedForRun: async () => {},
      authorizeHitlPublish,
    }));

    const prepare = await request(app)
      .post(`/newsletter/documents/doc-1/news/${articleId}/prepare-x-post`)
      .send({ collectionId: "collection-1", language: "tr" });

    const response = await request(app)
      .post(`/newsletter/documents/doc-1/news/${articleId}/approve-and-post-to-x`)
      .send({
        collectionId: "collection-1",
        language: "tr",
        postedNewsId: "posted-42",
        confirmation: `PUBLISH_X|doc-1|collection-1|${articleId}|tr|posted-42|hash-42|@ev_news_editorial`,
      });

    expect(prepare.status).toBe(200);
    expect(publisher.prepareNewsForApproval).toHaveBeenCalledWith({
      documentId: "doc-1",
      collectionId: "collection-1",
      articleId,
      language: "tr",
    });
    expect(response.status).toBe(200);
    expect(authorizeHitlPublish).toHaveBeenCalledTimes(2);
    expect(publisher.approveAndPublishNews).toHaveBeenCalledWith({
      documentId: "doc-1",
      collectionId: "collection-1",
      articleId,
      language: "tr",
      actor: "local-operator",
      postedNewsId: "posted-42",
      confirmation: `PUBLISH_X|doc-1|collection-1|${articleId}|tr|posted-42|hash-42|@ev_news_editorial`,
    });
  });

  it("returns the latest newsletter publishing context for a Turkish article", async () => {
    const service = createNewsletterServiceMock();
    service.findPublishingContextForArticle.mockResolvedValue({
      documentId: "doc-1",
      collectionId: "collection-1",
      articleId,
      language: "tr",
      approvalStatus: "pending",
      xPostStatus: "not_posted",
    });
    newsletterServiceFactoryMock.mockReturnValue(service);
    const app = express();
    app.use(express.json());
    app.use(createNewsletterRouter({
      markSourcesFetchedForRun: async () => {},
      authorizeHitlPublish: async () => {},
    }));

    const response = await request(app)
      .get(`/newsletter/news/${articleId}/x-publishing-context?language=tr`);

    expect(response.status).toBe(200);
    expect(response.body.context).toMatchObject({ documentId: "doc-1", articleId, language: "tr" });
    expect(service.findPublishingContextForArticle).toHaveBeenCalledWith(articleId, "tr");
  });

  it("rejects prepared-draft publishing before application dispatch without an operator session", async () => {
    newsletterServiceFactoryMock.mockReturnValue(createNewsletterServiceMock());
    const publisher = {
      publishApprovedNews: vi.fn(async () => ({})),
      prepareNewsForApproval: vi.fn(async () => ({})),
      approveAndPublishNews: vi.fn(async () => ({})),
      listPostedNews: vi.fn(async () => ({ items: [], total: 0 })),
    };
    newsPublishingServiceFactoryMock.mockReturnValue(publisher);
    const authError = Object.assign(new Error("Authorization: Bearer token is required"), {
      statusCode: 401,
      code: "auth_required",
    });
    const app = express();
    app.use(express.json());
    app.use(createNewsletterRouter({
      markSourcesFetchedForRun: async () => {},
      authorizeHitlPublish: vi.fn(async () => { throw authError; }),
    }));

    const response = await request(app)
      .post(`/newsletter/documents/doc-1/news/${articleId}/approve-and-post-to-x`)
      .send({
        collectionId: "collection-1",
        language: "tr",
        postedNewsId: "posted-42",
        confirmation: `PUBLISH_X|doc-1|collection-1|${articleId}|tr|posted-42|hash-42|@ev_news_editorial`,
      });

    expect(response.status).toBe(401);
    expect(response.body).toMatchObject({ code: "auth_required" });
    expect(publisher.approveAndPublishNews).not.toHaveBeenCalled();
  });

  it("approves one item but blocks legacy direct and bulk X publication bypasses", async () => {
    const service = createNewsletterServiceMock();
    newsletterServiceFactoryMock.mockReturnValue(service);
    const publisher = {
      publishApprovedNews: vi.fn(async () => ({ item: { id: "posted-42", status: "posted" }, alreadyPosted: false })),
      listPostedNews: vi.fn(async () => ({ items: [], total: 0 })),
    };
    newsPublishingServiceFactoryMock.mockReturnValue(publisher);
    const app = express();
    app.use(express.json());
    app.use(createNewsletterRouter({
      markSourcesFetchedForRun: async () => {},
      authorizeHitlPublish: async () => {},
    }));

    const approval = await request(app).post(`/newsletter/documents/doc-1/news/${articleId}/approval`).send({
      collectionId: "collection-1",
      approved: true,
    });
    const directPublish = await request(app).post(`/newsletter/documents/doc-1/news/${articleId}/post-to-x`).send({
      collectionId: "collection-1",
      language: "en",
    });
    const bulkPublish = await request(app).post("/newsletter/documents/doc-1/post-to-x").send({
      collectionId: "collection-1",
      language: "tr",
    });

    expect(approval.status).toBe(200);
    expect(service.approveNewsItem).toHaveBeenCalledWith(expect.objectContaining({ articleId, approved: true }));
    expect(directPublish.status).toBe(409);
    expect(directPublish.body).toMatchObject({ code: "hitl_draft_required" });
    expect(bulkPublish.status).toBe(409);
    expect(bulkPublish.body).toMatchObject({ code: "hitl_draft_required" });
    expect(publisher.publishApprovedNews).not.toHaveBeenCalled();
    expect(service.postDocumentToX).not.toHaveBeenCalled();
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
    app.use(createNewsletterRouter({ markSourcesFetchedForRun, authorizeHitlPublish: async () => {} }));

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
    app.use(createNewsletterRouter({
      markSourcesFetchedForRun: async () => {},
      authorizeHitlPublish: async () => {},
    }));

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
    app.use(createNewsletterRouter({ markSourcesFetchedForRun, authorizeHitlPublish: async () => {} }));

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
