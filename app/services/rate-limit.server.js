import { createHash } from "node:crypto";
import db from "../db.server.js";

export const RATE_LIMIT_CONFIG = {
  MAX_ATTEMPTS: 5,
  WINDOW_MS: 15 * 60 * 1000, // 15 minutes
  ACTION: "review_submit",
};

function hashIdentifier(shop, rawValue) {
  return createHash("sha256")
    .update(`${shop}:${rawValue}`)
    .digest("hex")
    .slice(0, 32);
}

/**
 * Derives a rate-limit identifier for an authenticated App Proxy request.
 * - Prefers Shopify-signed `logged_in_customer_id` when available.
 * - Uses forwarded IP headers only when TRUST_PROXY=true is explicitly configured.
 * - Falls back to a conservative per-product anonymous bucket.
 */
export function resolveRateLimitIdentifier({ request, url, shop, productId }) {
  const customerId = url.searchParams.get("logged_in_customer_id")?.trim();
  if (customerId) {
    return `customer:${customerId}`;
  }

  if (process.env.TRUST_PROXY === "true") {
    const forwardedFor = request.headers.get("x-forwarded-for");
    const firstIp = forwardedFor?.split(",")[0]?.trim();
    const realIp =
      firstIp ||
      request.headers.get("cf-connecting-ip")?.trim() ||
      request.headers.get("x-real-ip")?.trim();

    if (realIp) {
      return `ip:${hashIdentifier(shop, realIp)}`;
    }
  }

  return `anon:${productId || "global"}`;
}

/**
 * Persistent SQLite-backed fixed-window rate limiter scoped by shop + identifier.
 */
export async function checkAndIncrementRateLimit(
  {
    shop,
    identifier,
    action = RATE_LIMIT_CONFIG.ACTION,
    maxAttempts = RATE_LIMIT_CONFIG.MAX_ATTEMPTS,
    windowMs = RATE_LIMIT_CONFIG.WINDOW_MS,
    now = new Date(),
  },
  prismaClient = db,
) {
  return prismaClient.$transaction(async (tx) => {
    const existing = await tx.rateLimitEntry.findUnique({
      where: {
        shop_identifier_action: {
          shop,
          identifier,
          action,
        },
      },
    });

    if (!existing) {
      await tx.rateLimitEntry.create({
        data: {
          shop,
          identifier,
          action,
          attempts: 1,
          windowStart: now,
        },
      });

      return {
        allowed: true,
        remaining: Math.max(0, maxAttempts - 1),
        retryAfterSeconds: 0,
      };
    }

    const elapsedMs = now.getTime() - existing.windowStart.getTime();
    if (elapsedMs >= windowMs) {
      await tx.rateLimitEntry.update({
        where: { id: existing.id },
        data: {
          attempts: 1,
          windowStart: now,
        },
      });

      return {
        allowed: true,
        remaining: Math.max(0, maxAttempts - 1),
        retryAfterSeconds: 0,
      };
    }

    if (existing.attempts >= maxAttempts) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((windowMs - elapsedMs) / 1000),
      );

      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds,
      };
    }

    const updated = await tx.rateLimitEntry.update({
      where: { id: existing.id },
      data: {
        attempts: { increment: 1 },
      },
    });

    return {
      allowed: true,
      remaining: Math.max(0, maxAttempts - updated.attempts),
      retryAfterSeconds: 0,
    };
  });
}
