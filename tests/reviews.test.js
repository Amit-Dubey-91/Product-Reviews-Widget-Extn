import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { PrismaClient } from "@prisma/client";
import {
  validateReviewSubmission,
  normalizeProductId,
} from "../app/services/validation.server.js";
import { checkAndIncrementRateLimit } from "../app/services/rate-limit.server.js";
import {
  createPendingReview,
  getPublicReviewsForProduct,
  moderateReview,
} from "../app/services/reviews.server.js";
import {
  ensureReviewMetafieldDefinitions,
  RATING_COUNT_STANDARD_TEMPLATE_ID,
  RATING_STANDARD_TEMPLATE_ID,
  syncProductRatingMetafields,
} from "../app/services/metafields.server.js";

const TEST_DB_PATH = "/tmp/product-reviews-widget-test.sqlite";
const SOURCE_DB_PATH = path.resolve(process.cwd(), "prisma/dev.sqlite");

let prisma;

function createMockAdmin({
  failMetafieldsSet = false,
  existingDefinitions = [],
  enableUserErrors = [],
} = {}) {
  const calls = [];
  return {
    calls,
    async graphql(query, options) {
      const variables = options?.variables;
      calls.push({ query, variables });

      if (query.includes("metafieldDefinitionCreate")) {
        throw new Error("metafieldDefinitionCreate must not be called for reserved standard definitions");
      }

      if (query.includes("GetReviewMetafieldDefinitions")) {
        return new Response(
          JSON.stringify({
            data: {
              metafieldDefinitions: {
                nodes: existingDefinitions,
              },
            },
          }),
        );
      }

      if (query.includes("EnableStandardReviewMetafieldDefinition")) {
        return new Response(
          JSON.stringify({
            data: {
              standardMetafieldDefinitionEnable: {
                createdDefinition: {
                  id: "gid://shopify/MetafieldDefinition/1",
                  namespace: "reviews",
                  key: variables.id.endsWith("/6") ? "rating" : "rating_count",
                  type: { name: variables.id.endsWith("/6") ? "rating" : "number_integer" },
                },
                userErrors: enableUserErrors,
              },
            },
          }),
        );
      }

      if (query.includes("SetProductReviewMetafields")) {
        if (failMetafieldsSet) {
          return new Response(
            JSON.stringify({
              data: {
                metafieldsSet: {
                  metafields: [],
                  userErrors: [{ field: ["metafields"], message: "Simulated Shopify error" }],
                },
              },
            }),
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              metafieldsSet: {
                metafields: variables.metafields,
                userErrors: [],
              },
            },
          }),
        );
      }

      if (query.includes("DeleteProductRatingMetafield")) {
        return new Response(
          JSON.stringify({
            data: {
              metafieldsDelete: {
                deletedMetafields: variables.metafields,
                userErrors: [],
              },
            },
          }),
        );
      }

      return new Response(JSON.stringify({ data: {} }));
    },
  };
}

describe("Product Reviews Widget - Functional, Rating, and Metafield Tests", () => {
  before(async () => {
    fs.copyFileSync(SOURCE_DB_PATH, TEST_DB_PATH);
    prisma = new PrismaClient({
      datasources: {
        db: { url: `file:${TEST_DB_PATH}` },
      },
    });
    await prisma.$connect();
  });

  after(async () => {
    await prisma?.$disconnect();
    if (fs.existsSync(TEST_DB_PATH)) {
      fs.unlinkSync(TEST_DB_PATH);
    }
  });

  it("normalizes numeric and GID product IDs and rejects invalid ones", () => {
    assert.equal(normalizeProductId("123456789"), "123456789");
    assert.equal(normalizeProductId("gid://shopify/Product/987654321"), "987654321");
    assert.equal(normalizeProductId("0"), null);
    assert.equal(normalizeProductId("-5"), null);
    assert.equal(normalizeProductId("abc"), null);
    assert.equal(normalizeProductId(""), null);
  });

  it("validates review submissions and rejects invalid inputs and honeypot", () => {
    const valid = validateReviewSubmission({
      productId: "123456",
      name: "Amit",
      rating: 5,
      text: "Excellent product. Highly recommended.",
      website: "",
      status: "APPROVED", // must be ignored
    });
    assert.equal(valid.ok, true);
    assert.equal(valid.data.rating, 5);
    assert.equal("status" in valid.data, false);

    assert.equal(
      validateReviewSubmission({
        productId: "123456",
        name: "Amit",
        rating: 0,
        text: "Excellent product.",
        website: "",
      }).ok,
      false,
    );

    assert.equal(
      validateReviewSubmission({
        productId: "123456",
        name: "Amit",
        rating: 6,
        text: "Excellent product.",
        website: "",
      }).ok,
      false,
    );

    assert.equal(
      validateReviewSubmission({
        productId: "123456",
        name: "Amit",
        rating: 4.5,
        text: "Excellent product.",
        website: "",
      }).ok,
      false,
    );

    assert.equal(
      validateReviewSubmission({
        productId: "123456",
        name: "",
        rating: 5,
        text: "Excellent product.",
        website: "",
      }).ok,
      false,
    );

    assert.equal(
      validateReviewSubmission({
        productId: "123456",
        name: "Amit",
        rating: 5,
        text: "Short",
        website: "",
      }).ok,
      false,
    );

    assert.equal(
      validateReviewSubmission({
        productId: "123456",
        name: "Amit",
        rating: 5,
        text: "A".repeat(1001),
        website: "",
      }).ok,
      false,
    );

    const spam = validateReviewSubmission({
      productId: "123456",
      name: "Bot",
      rating: 5,
      text: "Buy cheap things here now!",
      website: "https://spam.example.com",
    });
    assert.equal(spam.ok, false);
    assert.equal(spam.isSpam, true);
  });

  it("enforces shop/product isolation, pending moderation, pagination, and rating/metafield calculations", async () => {
    const shopA = "shop-a.myshopify.com";
    const shopB = "shop-b.myshopify.com";
    const product1 = "111111111";
    const product2 = "222222222";
    const admin = createMockAdmin();

    // 1. Product with no reviews returns empty state
    const emptyRes = await getPublicReviewsForProduct(
      { shop: shopA, productId: product1 },
      prisma,
    );
    assert.equal(emptyRes.reviewCount, 0);
    assert.equal(emptyRes.averageRating, 0);
    assert.deepEqual(emptyRes.reviews, []);
    assert.equal(emptyRes.pagination.hasMore, false);

    // 2. Submit 5-star review -> PENDING, hidden from public
    const r1 = await createPendingReview(
      {
        shop: shopA,
        productId: product1,
        name: "Alice",
        rating: 5,
        text: "Amazing quality and fast shipping!",
      },
      prisma,
    );
    assert.equal(r1.status, "PENDING");

    const afterPending = await getPublicReviewsForProduct(
      { shop: shopA, productId: product1 },
      prisma,
    );
    assert.equal(afterPending.reviewCount, 0);

    // 3. Approve 5-star review -> avg 5.0, count 1
    const mod1 = await moderateReview(
      { shop: shopA, reviewId: r1.id, targetStatus: "APPROVED", admin },
      prisma,
    );
    assert.equal(mod1.syncResult.synced, true);
    assert.equal(mod1.syncResult.averageRating, 5.0);
    assert.equal(mod1.syncResult.reviewCount, 1);

    // Repeated approval does not duplicate counts
    const mod1Repeat = await moderateReview(
      { shop: shopA, reviewId: r1.id, targetStatus: "APPROVED", admin },
      prisma,
    );
    assert.equal(mod1Repeat.syncResult.averageRating, 5.0);
    assert.equal(mod1Repeat.syncResult.reviewCount, 1);

    // 4. Approve 3-star review -> avg 4.0, count 2
    const r2 = await createPendingReview(
      {
        shop: shopA,
        productId: product1,
        name: "Bob",
        rating: 3,
        text: "Good product overall, meets expectations.",
      },
      prisma,
    );
    const mod2 = await moderateReview(
      { shop: shopA, reviewId: r2.id, targetStatus: "APPROVED", admin },
      prisma,
    );
    assert.equal(mod2.syncResult.averageRating, 4.0);
    assert.equal(mod2.syncResult.reviewCount, 2);

    // 5. Submit pending 1-star review -> avg remains 4.0, count remains 2
    const r3 = await createPendingReview(
      {
        shop: shopA,
        productId: product1,
        name: "Charlie",
        rating: 1,
        text: "Not what I expected for this item.",
      },
      prisma,
    );
    const publicWithPending = await getPublicReviewsForProduct(
      { shop: shopA, productId: product1, page: 1, limit: 1 },
      prisma,
    );
    assert.equal(publicWithPending.averageRating, 4.0);
    assert.equal(publicWithPending.reviewCount, 2);
    assert.equal(publicWithPending.reviews.length, 1);
    assert.equal(publicWithPending.pagination.hasMore, true);

    // Verify public payload excludes shop and moderation fields
    assert.equal("shop" in publicWithPending.reviews[0], false);
    assert.equal("status" in publicWithPending.reviews[0], false);

    // 6. Reject approved 3-star review -> avg becomes 5.0, count becomes 1
    const modReject2 = await moderateReview(
      { shop: shopA, reviewId: r2.id, targetStatus: "REJECTED", admin },
      prisma,
    );
    assert.equal(modReject2.syncResult.averageRating, 5.0);
    assert.equal(modReject2.syncResult.reviewCount, 1);

    // 7. Cross-shop moderation is rejected
    await assert.rejects(
      () =>
        moderateReview(
          { shop: shopB, reviewId: r1.id, targetStatus: "REJECTED", admin },
          prisma,
        ),
      /Review not found/,
    );

    // 8. Different product and different shop remain isolated
    const otherProduct = await getPublicReviewsForProduct(
      { shop: shopA, productId: product2 },
      prisma,
    );
    assert.equal(otherProduct.reviewCount, 0);

    const otherShop = await getPublicReviewsForProduct(
      { shop: shopB, productId: product1 },
      prisma,
    );
    assert.equal(otherShop.reviewCount, 0);

    // 9. Reject all approved reviews -> count 0 and deletes rating metafield
    const modReject1 = await moderateReview(
      { shop: shopA, reviewId: r1.id, targetStatus: "REJECTED", admin },
      prisma,
    );
    assert.equal(modReject1.syncResult.reviewCount, 0);
    assert.equal(modReject1.syncResult.averageRating, 0);
    const deleteCalls = admin.calls.filter((c) =>
      c.query.includes("DeleteProductRatingMetafield"),
    );
    assert.ok(deleteCalls.length >= 1);

    // Reject pending r3 as well
    await moderateReview(
      { shop: shopA, reviewId: r3.id, targetStatus: "REJECTED", admin },
      prisma,
    );
  });

  it("handles metafield sync failure and supports retry", async () => {
    const shop = "sync-test.myshopify.com";
    const productId = "555555555";
    const failingAdmin = createMockAdmin({ failMetafieldsSet: true });

    const r = await createPendingReview(
      {
        shop,
        productId,
        name: "Dana",
        rating: 5,
        text: "Great product, testing metafield retry!",
      },
      prisma,
    );

    const failedMod = await moderateReview(
      { shop, reviewId: r.id, targetStatus: "APPROVED", admin: failingAdmin },
      prisma,
    );
    assert.equal(failedMod.syncResult.synced, false);
    assert.ok(failedMod.syncResult.error);

    const syncRowBefore = await prisma.productRatingSync.findUnique({
      where: { shop_productId: { shop, productId } },
    });
    assert.equal(syncRowBefore.synced, false);

    // Retry with healthy admin
    const healthyAdmin = createMockAdmin();
    const retryRes = await syncProductRatingMetafields(
      { shop, productId, admin: healthyAdmin },
      prisma,
    );
    assert.equal(retryRes.synced, true);
    assert.equal(retryRes.averageRating, 5.0);
    assert.equal(retryRes.reviewCount, 1);

    const setCall = healthyAdmin.calls.find((c) =>
      c.query.includes("SetProductReviewMetafields"),
    );
    assert.ok(setCall);
    const ratingInput = setCall.variables.metafields.find(
      (m) => m.key === "rating",
    );
    const countInput = setCall.variables.metafields.find(
      (m) => m.key === "rating_count",
    );
    assert.equal(
      ratingInput.value,
      JSON.stringify({ value: "5", scale_min: "1.0", scale_max: "5.0" }),
    );
    assert.equal(countInput.type, "number_integer");
    assert.equal(countInput.value, "1");
  });

  it("enables standard review metafield definitions idempotently and detects conflicts", async () => {
    // 1. Missing definitions -> enables standard templates 6 and 7
    const freshAdmin = createMockAdmin();
    await ensureReviewMetafieldDefinitions(freshAdmin);
    const enableCalls = freshAdmin.calls.filter((c) =>
      c.query.includes("EnableStandardReviewMetafieldDefinition"),
    );
    assert.equal(enableCalls.length, 2);
    assert.deepEqual(
      enableCalls.map((c) => c.variables),
      [
        { id: RATING_STANDARD_TEMPLATE_ID, ownerType: "PRODUCT" },
        { id: RATING_COUNT_STANDARD_TEMPLATE_ID, ownerType: "PRODUCT" },
      ],
    );

    // 2. Already enabled definitions -> skips enable mutation
    const alreadyEnabledAdmin = createMockAdmin({
      existingDefinitions: [
        { key: "rating", namespace: "reviews", type: { name: "rating" } },
        { key: "rating_count", namespace: "reviews", type: { name: "number_integer" } },
      ],
    });
    await ensureReviewMetafieldDefinitions(alreadyEnabledAdmin);
    assert.equal(
      alreadyEnabledAdmin.calls.filter((c) =>
        c.query.includes("EnableStandardReviewMetafieldDefinition"),
      ).length,
      0,
    );

    // 3. Concurrent TAKEN error -> handled gracefully
    const concurrentAdmin = createMockAdmin({
      enableUserErrors: [{ code: "TAKEN", message: "Key is in use" }],
    });
    await ensureReviewMetafieldDefinitions(concurrentAdmin);

    // 4. Type conflict -> throws clear error without overwriting
    const conflictAdmin = createMockAdmin({
      existingDefinitions: [
        { key: "rating", namespace: "reviews", type: { name: "single_line_text_field" } },
        { key: "rating_count", namespace: "reviews", type: { name: "number_integer" } },
      ],
    });
    await assert.rejects(
      () => ensureReviewMetafieldDefinitions(conflictAdmin),
      /Metafield definition conflict/,
    );
  });

  it("matches exact 5/5/2 regression scenario (4.0 -> 5.0 -> 4.0 -> 0) and ignores pending reviews", async () => {
    const shop = "regression-552.myshopify.com";
    const productId = "10531451011156";
    const admin = createMockAdmin();

    const r1 = await createPendingReview(
      { shop, productId, name: "Amit Dubey", rating: 5, text: "testing review number one" },
      prisma,
    );
    const r2 = await createPendingReview(
      { shop, productId, name: "Test review", rating: 5, text: "Testing reviews number two" },
      prisma,
    );
    const r3 = await createPendingReview(
      { shop, productId, name: "abc", rating: 2, text: "average testing review" },
      prisma,
    );

    await moderateReview({ shop, reviewId: r1.id, targetStatus: "APPROVED", admin }, prisma);
    await moderateReview({ shop, reviewId: r2.id, targetStatus: "APPROVED", admin }, prisma);
    const step1 = await moderateReview({ shop, reviewId: r3.id, targetStatus: "APPROVED", admin }, prisma);
    assert.equal(step1.syncResult.averageRating, 4.0);
    assert.equal(step1.syncResult.reviewCount, 3);

    // Submit pending review -> no change
    await createPendingReview(
      { shop, productId, name: "Pending User", rating: 1, text: "Pending review should not count" },
      prisma,
    );
    const public1 = await getPublicReviewsForProduct({ shop, productId }, prisma);
    assert.equal(public1.averageRating, 4.0);
    assert.equal(public1.reviewCount, 3);

    // Reject 2-star review -> 5.0, count 2
    const step2 = await moderateReview({ shop, reviewId: r3.id, targetStatus: "REJECTED", admin }, prisma);
    assert.equal(step2.syncResult.averageRating, 5.0);
    assert.equal(step2.syncResult.reviewCount, 2);

    // Approve 2-star review again -> 4.0, count 3
    const step3 = await moderateReview({ shop, reviewId: r3.id, targetStatus: "APPROVED", admin }, prisma);
    assert.equal(step3.syncResult.averageRating, 4.0);
    assert.equal(step3.syncResult.reviewCount, 3);

    // Reject all approved reviews -> count 0, rating deleted
    await moderateReview({ shop, reviewId: r1.id, targetStatus: "REJECTED", admin }, prisma);
    await moderateReview({ shop, reviewId: r2.id, targetStatus: "REJECTED", admin }, prisma);
    const step4 = await moderateReview({ shop, reviewId: r3.id, targetStatus: "REJECTED", admin }, prisma);
    assert.equal(step4.syncResult.reviewCount, 0);
    assert.equal(step4.syncResult.averageRating, 0);
  });

  it("enforces persistent database-backed rate limiting", async () => {
    const shop = "rate-limit-test.myshopify.com";
    const identifier = "customer:42";
    const t0 = new Date("2026-01-01T00:00:00.000Z");

    for (let i = 0; i < 5; i += 1) {
      const res = await checkAndIncrementRateLimit(
        { shop, identifier, now: t0 },
        prisma,
      );
      assert.equal(res.allowed, true);
    }

    const blocked = await checkAndIncrementRateLimit(
      { shop, identifier, now: new Date(t0.getTime() + 60_000) },
      prisma,
    );
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.retryAfterSeconds > 0);

    // After 15 minutes, window resets
    const afterWindow = await checkAndIncrementRateLimit(
      { shop, identifier, now: new Date(t0.getTime() + 16 * 60_000) },
      prisma,
    );
    assert.equal(afterWindow.allowed, true);
  });
});
