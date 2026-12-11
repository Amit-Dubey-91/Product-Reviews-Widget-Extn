import db from "../db.server.js";
import { toProductGid } from "./validation.server.js";

export const REVIEW_METAFIELD_NAMESPACE = "reviews";
export const RATING_METAFIELD_KEY = "rating";
export const RATING_COUNT_METAFIELD_KEY = "rating_count";

export const RATING_STANDARD_TEMPLATE_ID =
  "gid://shopify/StandardMetafieldDefinitionTemplate/6";
export const RATING_COUNT_STANDARD_TEMPLATE_ID =
  "gid://shopify/StandardMetafieldDefinitionTemplate/7";

const GET_REVIEW_DEFINITIONS_QUERY = `#graphql
  query GetReviewMetafieldDefinitions {
    metafieldDefinitions(ownerType: PRODUCT, namespace: "reviews", first: 20) {
      nodes {
        id
        name
        namespace
        key
        type {
          name
        }
      }
    }
  }
`;

const ENABLE_STANDARD_METAFIELD_DEFINITION_MUTATION = `#graphql
  mutation EnableStandardReviewMetafieldDefinition($id: ID!, $ownerType: MetafieldOwnerType!) {
    standardMetafieldDefinitionEnable(id: $id, ownerType: $ownerType) {
      createdDefinition {
        id
        namespace
        key
        type {
          name
        }
      }
      userErrors {
        field
        message
        code
      }
    }
  }
`;

const METAFIELDS_SET_MUTATION = `#graphql
  mutation SetProductReviewMetafields($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      metafields {
        id
        namespace
        key
        value
        type
      }
      userErrors {
        field
        message
        code
      }
    }
  }
`;

const METAFIELDS_DELETE_MUTATION = `#graphql
  mutation DeleteProductRatingMetafield($metafields: [MetafieldIdentifierInput!]!) {
    metafieldsDelete(metafields: $metafields) {
      deletedMetafields {
        ownerId
        namespace
        key
      }
      userErrors {
        field
        message
      }
    }
  }
`;

// Serializes metafield sync operations per shop + product to prevent stale writes.
const syncQueues = new Map();

function enqueueProductSync(key, task) {
  const previous = syncQueues.get(key) ?? Promise.resolve();
  const next = previous.then(task, task).finally(() => {
    if (syncQueues.get(key) === next) {
      syncQueues.delete(key);
    }
  });
  syncQueues.set(key, next);
  return next;
}

async function executeGraphql(admin, query, variables) {
  const response = await admin.graphql(query, variables ? { variables } : undefined);
  const json = await response.json();
  if (json.errors?.length) {
    const messages = json.errors.map((err) => err.message).join("; ");
    throw new Error(`Shopify GraphQL error: ${messages}`);
  }
  return json.data;
}

/**
 * Inspects existing `reviews` metafield definitions and activates Shopify's
 * standard `reviews.rating` and `reviews.rating_count` definitions when missing
 * via `standardMetafieldDefinitionEnable`, without overwriting conflicting types.
 */
export async function ensureReviewMetafieldDefinitions(admin) {
  const data = await executeGraphql(admin, GET_REVIEW_DEFINITIONS_QUERY);
  const existingNodes = data?.metafieldDefinitions?.nodes ?? [];
  const byKey = new Map(existingNodes.map((node) => [node.key, node]));

  const standardDefinitions = [
    {
      templateId: RATING_STANDARD_TEMPLATE_ID,
      namespace: REVIEW_METAFIELD_NAMESPACE,
      key: RATING_METAFIELD_KEY,
      type: "rating",
    },
    {
      templateId: RATING_COUNT_STANDARD_TEMPLATE_ID,
      namespace: REVIEW_METAFIELD_NAMESPACE,
      key: RATING_COUNT_METAFIELD_KEY,
      type: "number_integer",
    },
  ];

  const conflicts = [];

  for (const def of standardDefinitions) {
    const existing = byKey.get(def.key);
    if (existing) {
      if (existing.type?.name !== def.type) {
        conflicts.push(
          `${def.namespace}.${def.key} exists with type "${existing.type?.name}" instead of "${def.type}".`,
        );
      }
      continue;
    }

    const enableData = await executeGraphql(
      admin,
      ENABLE_STANDARD_METAFIELD_DEFINITION_MUTATION,
      {
        id: def.templateId,
        ownerType: "PRODUCT",
      },
    );

    const userErrors =
      enableData?.standardMetafieldDefinitionEnable?.userErrors ?? [];
    if (userErrors.length > 0) {
      // Ignore "TAKEN" if the standard definition was enabled concurrently.
      const nonTakenErrors = userErrors.filter((err) => err.code !== "TAKEN");
      if (nonTakenErrors.length > 0) {
        throw new Error(
          nonTakenErrors.map((err) => err.message).join("; "),
        );
      }
    }
  }

  if (conflicts.length > 0) {
    throw new Error(`Metafield definition conflict: ${conflicts.join(" ")}`);
  }
}

/**
 * Computes approved review aggregates for a shop + product from SQLite.
 */
export async function computeApprovedAggregate(
  { shop, productId },
  prismaClient = db,
) {
  const agg = await prismaClient.review.aggregate({
    where: {
      shop,
      productId,
      status: "APPROVED",
    },
    _avg: { rating: true },
    _count: { _all: true },
  });

  const reviewCount = agg._count._all;
  const averageRating =
    reviewCount > 0 ? Number((agg._avg.rating ?? 0).toFixed(1)) : 0;

  return { averageRating, reviewCount };
}

/**
 * Recalculates approved review aggregates and synchronizes Shopify product
 * metafields (`reviews.rating` and `reviews.rating_count`).
 * Persists sync status so failed updates can be retried from Admin.
 */
export async function syncProductRatingMetafields(
  { shop, productId, admin },
  prismaClient = db,
) {
  const queueKey = `${shop}:${productId}`;

  return enqueueProductSync(queueKey, async () => {
    const { averageRating, reviewCount } = await computeApprovedAggregate(
      { shop, productId },
      prismaClient,
    );

    await prismaClient.productRatingSync.upsert({
      where: {
        shop_productId: { shop, productId },
      },
      create: {
        shop,
        productId,
        averageRating,
        reviewCount,
        synced: false,
      },
      update: {
        averageRating,
        reviewCount,
        synced: false,
      },
    });

    if (!admin) {
      const errorMessage = "Missing Shopify Admin API client for metafield sync.";
      await prismaClient.productRatingSync.update({
        where: { shop_productId: { shop, productId } },
        data: { synced: false, lastError: errorMessage },
      });
      return {
        synced: false,
        averageRating,
        reviewCount,
        error: errorMessage,
      };
    }

    const productGid = toProductGid(productId);
    if (!productGid) {
      const errorMessage = `Invalid product ID for metafield sync: ${productId}`;
      await prismaClient.productRatingSync.update({
        where: { shop_productId: { shop, productId } },
        data: { synced: false, lastError: errorMessage },
      });
      return {
        synced: false,
        averageRating,
        reviewCount,
        error: errorMessage,
      };
    }

    try {
      await ensureReviewMetafieldDefinitions(admin);

      if (reviewCount > 0) {
        const ratingPayload = JSON.stringify({
          value: String(averageRating),
          scale_min: "1.0",
          scale_max: "5.0",
        });

        const setResult = await executeGraphql(admin, METAFIELDS_SET_MUTATION, {
          metafields: [
            {
              ownerId: productGid,
              namespace: REVIEW_METAFIELD_NAMESPACE,
              key: RATING_METAFIELD_KEY,
              type: "rating",
              value: ratingPayload,
            },
            {
              ownerId: productGid,
              namespace: REVIEW_METAFIELD_NAMESPACE,
              key: RATING_COUNT_METAFIELD_KEY,
              type: "number_integer",
              value: String(reviewCount),
            },
          ],
        });

        const userErrors = setResult?.metafieldsSet?.userErrors ?? [];
        if (userErrors.length > 0) {
          throw new Error(userErrors.map((e) => e.message).join("; "));
        }
      } else {
        const setCountResult = await executeGraphql(
          admin,
          METAFIELDS_SET_MUTATION,
          {
            metafields: [
              {
                ownerId: productGid,
                namespace: REVIEW_METAFIELD_NAMESPACE,
                key: RATING_COUNT_METAFIELD_KEY,
                type: "number_integer",
                value: "0",
              },
            ],
          },
        );

        const setErrors = setCountResult?.metafieldsSet?.userErrors ?? [];
        if (setErrors.length > 0) {
          throw new Error(setErrors.map((e) => e.message).join("; "));
        }

        const deleteResult = await executeGraphql(
          admin,
          METAFIELDS_DELETE_MUTATION,
          {
            metafields: [
              {
                ownerId: productGid,
                namespace: REVIEW_METAFIELD_NAMESPACE,
                key: RATING_METAFIELD_KEY,
              },
            ],
          },
        );

        const deleteErrors = deleteResult?.metafieldsDelete?.userErrors ?? [];
        if (deleteErrors.length > 0) {
          throw new Error(deleteErrors.map((e) => e.message).join("; "));
        }
      }

      await prismaClient.productRatingSync.update({
        where: { shop_productId: { shop, productId } },
        data: {
          averageRating,
          reviewCount,
          synced: true,
          lastError: null,
          lastSyncedAt: new Date(),
        },
      });

      return {
        synced: true,
        averageRating,
        reviewCount,
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : "Metafield sync failed.";

      await prismaClient.productRatingSync.update({
        where: { shop_productId: { shop, productId } },
        data: {
          averageRating,
          reviewCount,
          synced: false,
          lastError: errorMessage,
        },
      });

      return {
        synced: false,
        averageRating,
        reviewCount,
        error: errorMessage,
      };
    }
  });
}
