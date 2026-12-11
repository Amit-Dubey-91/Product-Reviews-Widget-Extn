import { useEffect } from "react";
import { useFetcher, useLoaderData, useNavigate, useRouteError } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import {
  fetchProductInfoMap,
  listAdminReviews,
  moderateReview,
} from "../services/reviews.server";
import { syncProductRatingMetafields } from "../services/metafields.server";
import { normalizeProductId } from "../services/validation.server";

const VALID_FILTERS = new Set(["ALL", "PENDING", "APPROVED", "REJECTED"]);

export const loader = async ({ request }) => {
  const { session, admin } = await authenticate.admin(request);
  const url = new URL(request.url);

  const rawStatus = (url.searchParams.get("status") || "ALL").toUpperCase();
  const statusFilter = VALID_FILTERS.has(rawStatus) ? rawStatus : "ALL";

  const rawPage = Number.parseInt(url.searchParams.get("page") || "1", 10);
  const page = Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;

  const data = await listAdminReviews({
    shop: session.shop,
    statusFilter,
    page,
    pageSize: 15,
  });

  const productIds = [
    ...data.reviews.map((r) => r.productId),
    ...data.failedSyncs.map((s) => s.productId),
  ];
  const productMap = await fetchProductInfoMap(admin, productIds);

  return {
    statusFilter,
    counts: data.counts,
    pagination: data.pagination,
    reviews: data.reviews.map((r) => ({
      id: r.id,
      productId: r.productId,
      name: r.name,
      rating: r.rating,
      text: r.text,
      status: r.status,
      createdAt: r.createdAt.toISOString(),
      moderatedAt: r.moderatedAt ? r.moderatedAt.toISOString() : null,
    })),
    failedSyncs: data.failedSyncs.map((s) => ({
      productId: s.productId,
      averageRating: s.averageRating,
      reviewCount: s.reviewCount,
      lastError: s.lastError,
    })),
    productInfo: Object.fromEntries(productMap.entries()),
  };
};

export const action = async ({ request }) => {
  const { session, admin } = await authenticate.admin(request);
  const formData = await request.formData();
  const intent = String(formData.get("intent") || "");

  if (intent === "moderate") {
    const reviewId = String(formData.get("reviewId") || "").trim();
    const targetStatus = String(formData.get("targetStatus") || "").trim();

    if (!reviewId || (targetStatus !== "APPROVED" && targetStatus !== "REJECTED")) {
      return {
        ok: false,
        action: "moderate",
        message: "Invalid moderation request.",
      };
    }

    try {
      const { review, syncResult } = await moderateReview({
        shop: session.shop,
        reviewId,
        targetStatus,
        admin,
      });

      if (!syncResult.synced) {
        return {
          ok: true,
          action: "moderate",
          reviewId: review.id,
          targetStatus: review.status,
          synced: false,
          syncError: syncResult.error,
          message:
            "Review status updated, but Shopify metafield synchronization failed. Please retry sync.",
        };
      }

      return {
        ok: true,
        action: "moderate",
        reviewId: review.id,
        targetStatus: review.status,
        synced: true,
        message: `Review ${targetStatus.toLowerCase()} and product rating metafields synchronized.`,
      };
    } catch (error) {
      return {
        ok: false,
        action: "moderate",
        message:
          error instanceof Error
            ? error.message
            : "Unable to moderate review.",
      };
    }
  }

  if (intent === "retry_sync") {
    const productId = normalizeProductId(formData.get("productId"));
    if (!productId) {
      return {
        ok: false,
        action: "retry_sync",
        message: "Invalid product ID for metafield synchronization.",
      };
    }

    const syncResult = await syncProductRatingMetafields({
      shop: session.shop,
      productId,
      admin,
    });

    if (!syncResult.synced) {
      return {
        ok: false,
        action: "retry_sync",
        productId,
        synced: false,
        syncError: syncResult.error,
        message: `Metafield synchronization failed: ${syncResult.error || "Unknown error"}`,
      };
    }

    return {
      ok: true,
      action: "retry_sync",
      productId,
      synced: true,
      message: "Product rating metafields synchronized successfully.",
    };
  }

  return {
    ok: false,
    message: "Unsupported action.",
  };
};

function formatStars(rating) {
  const safeRating = Math.max(1, Math.min(5, Number(rating) || 0));
  return `${"★".repeat(safeRating)}${"☆".repeat(5 - safeRating)}`;
}

function getStatusTone(status) {
  if (status === "APPROVED") return "success";
  if (status === "REJECTED") return "critical";
  return "warning";
}

function formatDate(isoString) {
  try {
    return new Intl.DateTimeFormat("en-US", {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(isoString));
  } catch {
    return isoString;
  }
}

export default function ProductReviewsPage() {
  const {
    statusFilter,
    counts,
    pagination,
    reviews,
    failedSyncs,
    productInfo,
  } = useLoaderData();
  const fetcher = useFetcher();
  const navigate = useNavigate();
  const shopify = useAppBridge();

  const isSubmitting =
    fetcher.state === "submitting" || fetcher.state === "loading";
  const activeReviewId = fetcher.formData?.get("reviewId");
  const activeTargetStatus = fetcher.formData?.get("targetStatus");
  const activeRetryProductId = fetcher.formData?.get("productId");
  const activeIntent = fetcher.formData?.get("intent");

  useEffect(() => {
    if (!fetcher.data?.message) return;

    if (fetcher.data.ok && fetcher.data.synced !== false) {
      shopify.toast.show(fetcher.data.message);
    } else {
      shopify.toast.show(fetcher.data.message, { isError: true });
    }
  }, [fetcher.data, shopify]);

  const navigateWithParams = (nextStatus, nextPage = 1) => {
    const params = new URLSearchParams();
    if (nextStatus && nextStatus !== "ALL") {
      params.set("status", nextStatus);
    }
    if (nextPage > 1) {
      params.set("page", String(nextPage));
    }
    const query = params.toString();
    navigate(query ? `/app/reviews?${query}` : "/app/reviews");
  };

  const submitModeration = (reviewId, targetStatus) => {
    fetcher.submit(
      {
        intent: "moderate",
        reviewId,
        targetStatus,
      },
      { method: "POST" },
    );
  };

  const submitRetrySync = (productId) => {
    fetcher.submit(
      {
        intent: "retry_sync",
        productId,
      },
      { method: "POST" },
    );
  };

  const filterOptions = [
    { key: "ALL", label: `All (${counts.total})` },
    { key: "PENDING", label: `Pending (${counts.pending})` },
    { key: "APPROVED", label: `Approved (${counts.approved})` },
    { key: "REJECTED", label: `Rejected (${counts.rejected})` },
  ];

  return (
    <s-page heading="Product Reviews">
      <s-section heading="Overview">
        <s-stack direction="inline" gap="base">
          <s-box
            padding="base"
            borderWidth="base"
            borderRadius="base"
            background="subdued"
          >
            <s-stack direction="block" gap="small">
              <s-text tone="subdued">Total reviews</s-text>
              <s-heading>{counts.total}</s-heading>
            </s-stack>
          </s-box>
          <s-box
            padding="base"
            borderWidth="base"
            borderRadius="base"
            background="subdued"
          >
            <s-stack direction="block" gap="small">
              <s-text tone="subdued">Pending reviews</s-text>
              <s-heading>{counts.pending}</s-heading>
            </s-stack>
          </s-box>
          <s-box
            padding="base"
            borderWidth="base"
            borderRadius="base"
            background="subdued"
          >
            <s-stack direction="block" gap="small">
              <s-text tone="subdued">Approved reviews</s-text>
              <s-heading>{counts.approved}</s-heading>
            </s-stack>
          </s-box>
          <s-box
            padding="base"
            borderWidth="base"
            borderRadius="base"
            background="subdued"
          >
            <s-stack direction="block" gap="small">
              <s-text tone="subdued">Rejected reviews</s-text>
              <s-heading>{counts.rejected}</s-heading>
            </s-stack>
          </s-box>
        </s-stack>
      </s-section>

      {fetcher.data && !fetcher.data.ok && (
        <s-section>
          <s-banner tone="critical" heading="Action failed">
            <s-paragraph>{fetcher.data.message}</s-paragraph>
          </s-banner>
        </s-section>
      )}

      {fetcher.data?.ok && fetcher.data.synced === false && (
        <s-section>
          <s-banner tone="warning" heading="Metafield sync incomplete">
            <s-paragraph>
              {fetcher.data.message}{" "}
              {fetcher.data.syncError ? `(${fetcher.data.syncError})` : ""}
            </s-paragraph>
          </s-banner>
        </s-section>
      )}

      {failedSyncs.length > 0 && (
        <s-section heading="Pending Metafield Resynchronization">
          <s-banner tone="warning" heading="Some product rating metafields are out of sync">
            <s-stack direction="block" gap="small">
              {failedSyncs.map((syncItem) => {
                const productTitle =
                  productInfo[syncItem.productId]?.title ||
                  `Product #${syncItem.productId}`;
                const retryingThis =
                  isSubmitting &&
                  activeIntent === "retry_sync" &&
                  activeRetryProductId === syncItem.productId;

                return (
                  <s-stack
                    key={syncItem.productId}
                    direction="inline"
                    gap="base"
                  >
                    <s-text>
                      {productTitle} (Avg: {syncItem.averageRating}, Count:{" "}
                      {syncItem.reviewCount}) —{" "}
                      {syncItem.lastError || "Sync failed"}
                    </s-text>
                    <s-button
                      variant="secondary"
                      onClick={() => submitRetrySync(syncItem.productId)}
                      {...(retryingThis ? { loading: true } : {})}
                    >
                      Retry sync
                    </s-button>
                  </s-stack>
                );
              })}
            </s-stack>
          </s-banner>
        </s-section>
      )}

      <s-section heading="Moderation Queue">
        <s-stack direction="block" gap="base">
          <s-stack direction="inline" gap="small">
            {filterOptions.map((option) => (
              <s-button
                key={option.key}
                variant={statusFilter === option.key ? "primary" : "secondary"}
                onClick={() => navigateWithParams(option.key, 1)}
              >
                {option.label}
              </s-button>
            ))}
          </s-stack>

          {reviews.length === 0 ? (
            <s-box
              padding="large"
              borderWidth="base"
              borderRadius="base"
              background="subdued"
            >
              <s-stack direction="block" gap="small">
                <s-heading>No reviews found</s-heading>
                <s-paragraph>
                  {statusFilter === "ALL"
                    ? "Customer reviews submitted from your storefront will appear here for moderation."
                    : `There are currently no ${statusFilter.toLowerCase()} reviews.`}
                </s-paragraph>
              </s-stack>
            </s-box>
          ) : (
            <s-stack direction="block" gap="base">
              {reviews.map((review) => {
                const productTitle =
                  productInfo[review.productId]?.title ||
                  `Product #${review.productId}`;
                const approvingThis =
                  isSubmitting &&
                  activeIntent === "moderate" &&
                  activeReviewId === review.id &&
                  activeTargetStatus === "APPROVED";
                const rejectingThis =
                  isSubmitting &&
                  activeIntent === "moderate" &&
                  activeReviewId === review.id &&
                  activeTargetStatus === "REJECTED";

                return (
                  <s-box
                    key={review.id}
                    padding="base"
                    borderWidth="base"
                    borderRadius="base"
                  >
                    <s-stack direction="block" gap="small">
                      <s-stack direction="inline" gap="base">
                        <s-heading>{review.name}</s-heading>
                        <s-badge tone={getStatusTone(review.status)}>
                          {review.status}
                        </s-badge>
                        <s-text tone="subdued">
                          {formatStars(review.rating)} ({review.rating}/5)
                        </s-text>
                      </s-stack>

                      <s-text tone="subdued">
                        Product: {productTitle} • Submitted{" "}
                        {formatDate(review.createdAt)}
                      </s-text>

                      <s-paragraph>{review.text}</s-paragraph>

                      <s-stack direction="inline" gap="small">
                        <s-button
                          variant="primary"
                          disabled={review.status === "APPROVED" || isSubmitting}
                          onClick={() =>
                            submitModeration(review.id, "APPROVED")
                          }
                          {...(approvingThis ? { loading: true } : {})}
                        >
                          Approve
                        </s-button>
                        <s-button
                          variant="secondary"
                          tone="critical"
                          disabled={review.status === "REJECTED" || isSubmitting}
                          onClick={() =>
                            submitModeration(review.id, "REJECTED")
                          }
                          {...(rejectingThis ? { loading: true } : {})}
                        >
                          Reject
                        </s-button>
                      </s-stack>
                    </s-stack>
                  </s-box>
                );
              })}
            </s-stack>
          )}

          {pagination.totalPages > 1 && (
            <s-stack direction="inline" gap="base">
              <s-button
                variant="secondary"
                disabled={pagination.page <= 1}
                onClick={() =>
                  navigateWithParams(statusFilter, pagination.page - 1)
                }
              >
                Previous
              </s-button>
              <s-text>
                Page {pagination.page} of {pagination.totalPages}
              </s-text>
              <s-button
                variant="secondary"
                disabled={pagination.page >= pagination.totalPages}
                onClick={() =>
                  navigateWithParams(statusFilter, pagination.page + 1)
                }
              >
                Next
              </s-button>
            </s-stack>
          )}
        </s-stack>
      </s-section>
    </s-page>
  );
}

export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
