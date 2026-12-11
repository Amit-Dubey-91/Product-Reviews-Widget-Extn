const PRODUCT_GID_PREFIX = "gid://shopify/Product/";
const NUMERIC_ID_REGEX = /^[1-9]\d{0,19}$/;

export const REVIEW_VALIDATION = {
  NAME_MIN: 2,
  NAME_MAX: 80,
  TEXT_MIN: 10,
  TEXT_MAX: 1000,
  RATING_MIN: 1,
  RATING_MAX: 5,
  DEFAULT_PAGE_SIZE: 5,
  MAX_PAGE_SIZE: 20,
};

/**
 * Normalizes a Shopify product ID (numeric string, integer, or GID)
 * into a canonical numeric string ID, or returns null if invalid.
 */
export function normalizeProductId(rawProductId) {
  if (rawProductId === null || rawProductId === undefined) {
    return null;
  }

  let value;
  if (typeof rawProductId === "number") {
    if (!Number.isSafeInteger(rawProductId) || rawProductId <= 0) {
      return null;
    }
    value = String(rawProductId);
  } else if (typeof rawProductId === "string") {
    value = rawProductId.trim();
    if (value.startsWith(PRODUCT_GID_PREFIX)) {
      value = value.slice(PRODUCT_GID_PREFIX.length).trim();
    }
  } else {
    return null;
  }

  if (!NUMERIC_ID_REGEX.test(value)) {
    return null;
  }

  return value;
}

/**
 * Converts a raw or normalized product ID into a Shopify Product GID.
 */
export function toProductGid(rawProductId) {
  const normalized = normalizeProductId(rawProductId);
  if (!normalized) {
    return null;
  }
  return `${PRODUCT_GID_PREFIX}${normalized}`;
}

/**
 * Validates and normalizes a review submission payload.
 * Never accepts client-supplied status or shop fields.
 */
export function validateReviewSubmission(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return {
      ok: false,
      status: 400,
      error: "Invalid request payload.",
    };
  }

  // Honeypot check: bots often fill hidden fields like "website".
  if (
    payload.website !== undefined &&
    payload.website !== null &&
    String(payload.website).trim() !== ""
  ) {
    return {
      ok: false,
      isSpam: true,
      status: 400,
      error: "Unable to submit your review. Please try again.",
    };
  }

  const fieldErrors = {};

  const productId = normalizeProductId(payload.productId);
  if (!productId) {
    fieldErrors.productId = "Valid product ID is required.";
  }

  const rawName = typeof payload.name === "string" ? payload.name.trim() : "";
  if (
    rawName.length < REVIEW_VALIDATION.NAME_MIN ||
    rawName.length > REVIEW_VALIDATION.NAME_MAX
  ) {
    fieldErrors.name = `Name must be between ${REVIEW_VALIDATION.NAME_MIN} and ${REVIEW_VALIDATION.NAME_MAX} characters.`;
  }

  let parsedRating = null;
  if (typeof payload.rating === "number") {
    if (Number.isInteger(payload.rating)) {
      parsedRating = payload.rating;
    }
  } else if (typeof payload.rating === "string") {
    const trimmedRating = payload.rating.trim();
    if (/^\d+$/.test(trimmedRating)) {
      parsedRating = Number.parseInt(trimmedRating, 10);
    }
  }

  if (
    parsedRating === null ||
    !Number.isInteger(parsedRating) ||
    parsedRating < REVIEW_VALIDATION.RATING_MIN ||
    parsedRating > REVIEW_VALIDATION.RATING_MAX
  ) {
    fieldErrors.rating = `Rating must be an integer between ${REVIEW_VALIDATION.RATING_MIN} and ${REVIEW_VALIDATION.RATING_MAX}.`;
  }

  const rawText = typeof payload.text === "string" ? payload.text.trim() : "";
  if (
    rawText.length < REVIEW_VALIDATION.TEXT_MIN ||
    rawText.length > REVIEW_VALIDATION.TEXT_MAX
  ) {
    fieldErrors.text = `Review text must be between ${REVIEW_VALIDATION.TEXT_MIN} and ${REVIEW_VALIDATION.TEXT_MAX} characters.`;
  }

  if (Object.keys(fieldErrors).length > 0) {
    const firstError = Object.values(fieldErrors)[0];
    return {
      ok: false,
      status: 400,
      error: firstError,
      fieldErrors,
    };
  }

  return {
    ok: true,
    data: {
      productId,
      name: rawName,
      rating: parsedRating,
      text: rawText,
    },
  };
}

/**
 * Parses bounded pagination parameters for public review listing.
 */
export function parsePaginationParams(urlSearchParams) {
  const rawPage = urlSearchParams.get("page");
  const rawLimit = urlSearchParams.get("limit");

  let page = 1;
  if (rawPage !== null && rawPage !== "") {
    const parsed = Number.parseInt(rawPage, 10);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 1000) {
      page = parsed;
    }
  }

  let limit = REVIEW_VALIDATION.DEFAULT_PAGE_SIZE;
  if (rawLimit !== null && rawLimit !== "") {
    const parsed = Number.parseInt(rawLimit, 10);
    if (Number.isInteger(parsed) && parsed >= 1) {
      limit = Math.min(parsed, REVIEW_VALIDATION.MAX_PAGE_SIZE);
    }
  }

  return { page, limit };
}

