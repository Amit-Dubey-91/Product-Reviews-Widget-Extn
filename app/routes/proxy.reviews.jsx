import { authenticate } from "../shopify.server";
import {
  checkAndIncrementRateLimit,
  resolveRateLimitIdentifier,
} from "../services/rate-limit.server";
import {
  createPendingReview,
  getPublicReviewsForProduct,
  verifyProductExistsInShop,
} from "../services/reviews.server";
import {
  normalizeProductId,
  parsePaginationParams,
  validateReviewSubmission,
} from "../services/validation.server";

const MAX_BODY_BYTES = 16 * 1024; // 16 KB

const NO_CACHE_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
  Pragma: "no-cache",
  Expires: "0",
};

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...NO_CACHE_HEADERS,
      ...extraHeaders,
    },
  });
}

async function authenticateProxyRequest(request) {
  try {
    const context = await authenticate.public.appProxy(request);
    if (!context?.session?.shop || !context?.admin) {
      return {
        ok: false,
        response: jsonResponse(
          {
            success: false,
            message: "App installation session is unavailable for this shop.",
          },
          401,
        ),
      };
    }

    return {
      ok: true,
      shop: context.session.shop,
      admin: context.admin,
    };
  } catch (error) {
    if (error instanceof Response) {
      return {
        ok: false,
        response: jsonResponse(
          {
            success: false,
            message: "Invalid or missing App Proxy signature.",
          },
          error.status || 400,
        ),
      };
    }

    return {
      ok: false,
      response: jsonResponse(
        {
          success: false,
          message: "Unable to authenticate request.",
        },
        401,
      ),
    };
  }
}

export const loader = async ({ request }) => {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonResponse(
      { success: false, message: "Method not allowed." },
      405,
      { Allow: "GET, POST" },
    );
  }

  const auth = await authenticateProxyRequest(request);
  if (!auth.ok) {
    return auth.response;
  }

  try {
    const url = new URL(request.url);
    const productId = normalizeProductId(url.searchParams.get("productId"));

    if (!productId) {
      return jsonResponse(
        {
          success: false,
          message: "A valid productId query parameter is required.",
        },
        400,
      );
    }

    const { page, limit } = parsePaginationParams(url.searchParams);
    const result = await getPublicReviewsForProduct({
      shop: auth.shop,
      productId,
      page,
      limit,
    });

    return jsonResponse({
      success: true,
      averageRating: result.averageRating,
      reviewCount: result.reviewCount,
      reviews: result.reviews,
      pagination: result.pagination,
    });
  } catch {
    return jsonResponse(
      {
        success: false,
        message: "Unable to load reviews at this time.",
      },
      500,
    );
  }
};

export const action = async ({ request }) => {
  if (request.method !== "POST") {
    return jsonResponse(
      { success: false, message: "Method not allowed." },
      405,
      { Allow: "GET, POST" },
    );
  }

  const auth = await authenticateProxyRequest(request);
  if (!auth.ok) {
    return auth.response;
  }

  const contentType = request.headers.get("content-type") || "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return jsonResponse(
      {
        success: false,
        message: "Unsupported content type. Expected application/json.",
      },
      415,
    );
  }

  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader) {
    const contentLength = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
      return jsonResponse(
        {
          success: false,
          message: "Request payload is too large.",
        },
        413,
      );
    }
  }

  let rawBody;
  try {
    rawBody = await request.text();
  } catch {
    return jsonResponse(
      {
        success: false,
        message: "Unable to read request body.",
      },
      400,
    );
  }

  if (new TextEncoder().encode(rawBody).length > MAX_BODY_BYTES) {
    return jsonResponse(
      {
        success: false,
        message: "Request payload is too large.",
      },
      413,
    );
  }

  let parsedBody;
  try {
    parsedBody = JSON.parse(rawBody);
  } catch {
    return jsonResponse(
      {
        success: false,
        message: "Invalid JSON payload.",
      },
      400,
    );
  }

  const validation = validateReviewSubmission(parsedBody);
  if (!validation.ok) {
    return jsonResponse(
      {
        success: false,
        message: validation.error,
        ...(validation.fieldErrors ? { errors: validation.fieldErrors } : {}),
      },
      validation.status || 400,
    );
  }

  try {
    const url = new URL(request.url);
    const identifier = resolveRateLimitIdentifier({
      request,
      url,
      shop: auth.shop,
      productId: validation.data.productId,
    });

    const rateLimit = await checkAndIncrementRateLimit({
      shop: auth.shop,
      identifier,
    });

    if (!rateLimit.allowed) {
      return jsonResponse(
        {
          success: false,
          message: "Too many submissions. Please try again later.",
        },
        429,
        {
          "Retry-After": String(rateLimit.retryAfterSeconds),
        },
      );
    }

    const { exists } = await verifyProductExistsInShop(
      auth.admin,
      validation.data.productId,
    );

    if (!exists) {
      return jsonResponse(
        {
          success: false,
          message: "The specified product was not found in this store.",
        },
        404,
      );
    }

    await createPendingReview({
      shop: auth.shop,
      productId: validation.data.productId,
      name: validation.data.name,
      rating: validation.data.rating,
      text: validation.data.text,
    });

    return jsonResponse(
      {
        success: true,
        message: "Thank you for your review! It will be published after approval.",
      },
      201,
    );
  } catch {
    return jsonResponse(
      {
        success: false,
        message: "Unable to submit your review. Please try again.",
      },
      500,
    );
  }
};
