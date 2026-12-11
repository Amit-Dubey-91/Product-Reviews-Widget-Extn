import db from "../db.server.js";
import {
  computeApprovedAggregate,
  syncProductRatingMetafields,
} from "./metafields.server.js";
import { normalizeProductId, toProductGid } from "./validation.server.js";

const VERIFY_PRODUCT_QUERY = `#graphql
  query VerifyProductInShop($id: ID!) {
    product(id: $id) {
      id
      title
      handle
      status
    }
  }
`;

const FETCH_PRODUCT_TITLES_QUERY = `#graphql
  query FetchProductTitles($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Product {
        id
        title
        handle
      }
    }
  }
`;

/**
 * Confirms that a product ID exists in the authenticated shop via Admin GraphQL.
 */
export async function verifyProductExistsInShop(admin, rawProductId) {
  const productGid = toProductGid(rawProductId);
  if (!productGid) {
    return { exists: false, product: null };
  }

  const response = await admin.graphql(VERIFY_PRODUCT_QUERY, {
    variables: { id: productGid },
  });
  const json = await response.json();

  if (json.errors?.length) {
    throw new Error(json.errors.map((e) => e.message).join("; "));
  }

  const product = json.data?.product ?? null;
  return {
    exists: Boolean(product?.id),
    product,
  };
}

/**
 * Fetches approved public reviews for a single product in a single shop.
 * Excludes shop domain, moderation timestamps, and internal fields.
 */
export async function getPublicReviewsForProduct(
  { shop, productId, page = 1, limit = 5 },
  prismaClient = db,
) {
  const normalizedProductId = normalizeProductId(productId);
  if (!normalizedProductId) {
    throw new Error("Invalid productId.");
  }

  const skip = (page - 1) * limit;

  const [aggregate, rows] = await Promise.all([
    computeApprovedAggregate(
      { shop, productId: normalizedProductId },
      prismaClient,
    ),
    prismaClient.review.findMany({
      where: {
        shop,
        productId: normalizedProductId,
        status: "APPROVED",
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip,
      take: limit + 1,
      select: {
        id: true,
        name: true,
        rating: true,
        text: true,
        createdAt: true,
      },
    }),
  ]);

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;

  return {
    averageRating: aggregate.averageRating,
    reviewCount: aggregate.reviewCount,
    reviews: pageRows.map((review) => ({
      id: review.id,
      name: review.name,
      rating: review.rating,
      text: review.text,
      createdAt: review.createdAt.toISOString(),
    })),
    pagination: {
      hasMore,
    },
  };
}

/**
 * Creates a new review always starting in PENDING status.
 */
export async function createPendingReview(
  { shop, productId, name, rating, text },
  prismaClient = db,
) {
  const normalizedProductId = normalizeProductId(productId);
  if (!normalizedProductId) {
    throw new Error("Invalid productId.");
  }

  return prismaClient.review.create({
    data: {
      shop,
      productId: normalizedProductId,
      name,
      rating,
      text,
      status: "PENDING",
    },
    select: {
      id: true,
      status: true,
      createdAt: true,
    },
  });
}

/**
 * Lists reviews and summary counts for the embedded Admin moderation dashboard.
 */
export async function listAdminReviews(
  { shop, statusFilter = "ALL", page = 1, pageSize = 20 },
  prismaClient = db,
) {
  const validStatuses = new Set(["PENDING", "APPROVED", "REJECTED"]);
  const where = {
    shop,
    ...(validStatuses.has(statusFilter) ? { status: statusFilter } : {}),
  };

  const skip = (page - 1) * pageSize;

  const [groupedCounts, filteredTotal, reviews, failedSyncs] = await Promise.all([
    prismaClient.review.groupBy({
      by: ["status"],
      where: { shop },
      _count: { _all: true },
    }),
    prismaClient.review.count({ where }),
    prismaClient.review.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip,
      take: pageSize,
    }),
    prismaClient.productRatingSync.findMany({
      where: { shop, synced: false },
      orderBy: { updatedAt: "desc" },
    }),
  ]);

  const counts = {
    total: 0,
    pending: 0,
    approved: 0,
    rejected: 0,
  };

  for (const row of groupedCounts) {
    const count = row._count._all;
    counts.total += count;
    if (row.status === "PENDING") counts.pending = count;
    if (row.status === "APPROVED") counts.approved = count;
    if (row.status === "REJECTED") counts.rejected = count;
  }

  return {
    counts,
    reviews,
    pagination: {
      page,
      pageSize,
      totalItems: filteredTotal,
      totalPages: Math.max(1, Math.ceil(filteredTotal / pageSize)),
    },
    failedSyncs,
  };
}

/**
 * Fetches product titles from Shopify Admin GraphQL for a set of product IDs.
 * Gracefully degrades to fallback titles if the API call fails.
 */
export async function fetchProductInfoMap(admin, productIds) {
  const uniqueIds = [...new Set(productIds.map(normalizeProductId).filter(Boolean))];
  const map = new Map();

  if (uniqueIds.length === 0 || !admin) {
    return map;
  }

  try {
    const gids = uniqueIds.map((id) => toProductGid(id)).filter(Boolean);
    const response = await admin.graphql(FETCH_PRODUCT_TITLES_QUERY, {
      variables: { ids: gids },
    });
    const json = await response.json();
    const nodes = json.data?.nodes ?? [];

    for (const node of nodes) {
      if (node?.id) {
        const normalizedId = normalizeProductId(node.id);
        if (normalizedId) {
          map.set(normalizedId, {
            id: normalizedId,
            title: node.title,
            handle: node.handle,
          });
        }
      }
    }
  } catch {
    // Fallback to product IDs in UI if product lookup fails.
  }

  return map;
}

/**
 * Moderates a review belonging to the authenticated shop and synchronizes
 * Shopify product rating metafields.
 */
export async function moderateReview(
  { shop, reviewId, targetStatus, admin },
  prismaClient = db,
) {
  if (targetStatus !== "APPROVED" && targetStatus !== "REJECTED") {
    throw new Error("Unsupported moderation status.");
  }

  const updatedReview = await prismaClient.$transaction(async (tx) => {
    const existing = await tx.review.findFirst({
      where: {
        id: reviewId,
        shop,
      },
    });

    if (!existing) {
      const error = new Error("Review not found for this shop.");
      error.status = 404;
      throw error;
    }

    return tx.review.update({
      where: { id: existing.id },
      data: {
        status: targetStatus,
        moderatedAt: new Date(),
      },
    });
  });

  const syncResult = await syncProductRatingMetafields(
    {
      shop,
      productId: updatedReview.productId,
      admin,
    },
    prismaClient,
  );

  return {
    review: updatedReview,
    syncResult,
  };
}
