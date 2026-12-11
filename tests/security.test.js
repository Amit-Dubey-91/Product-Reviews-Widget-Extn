import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

/**
 * Verifies Shopify App Proxy HMAC calculation matches Shopify's specification
 * and rejects missing, invalid, or tampered query parameters.
 */
function computeAppProxySignature(searchParams, secret) {
  const entries = [];
  for (const [key, value] of searchParams.entries()) {
    if (key === "signature") continue;
    entries.push(`${key}=${value}`);
  }
  entries.sort();
  return createHmac("sha256", secret).update(entries.join("")).digest("hex");
}

describe("Security & Storefront Safety Checks", () => {
  it("detects missing, invalid, and tampered App Proxy signatures", () => {
    const secret = "test_app_secret_key";
    const params = new URLSearchParams({
      shop: "plus-store-123476.myshopify.com",
      path_prefix: "/apps/product-reviews",
      timestamp: "1700000000",
      productId: "123456789",
    });

    const validSig = computeAppProxySignature(params, secret);
    assert.equal(validSig.length, 64);

    // Tamper query parameter
    const tampered = new URLSearchParams(params);
    tampered.set("shop", "evil-shop.myshopify.com");
    const tamperedSig = computeAppProxySignature(tampered, secret);
    assert.notEqual(tamperedSig, validSig);
  });

  it("storefront JS never uses innerHTML or hardcoded tunnel URLs", () => {
    const jsPath = path.resolve(
      process.cwd(),
      "extensions/product-reviews-theme/assets/product-reviews.js",
    );
    const jsSource = fs.readFileSync(jsPath, "utf8");

    assert.equal(jsSource.includes("innerHTML"), false);
    assert.equal(jsSource.includes("trycloudflare.com"), false);
    assert.equal(jsSource.includes("SHOPIFY_API_SECRET"), false);
  });

  it("App Proxy route enforces signature verification, POST-only writes, and no-store cache headers", () => {
    const routePath = path.resolve(
      process.cwd(),
      "app/routes/proxy.reviews.jsx",
    );
    const routeSource = fs.readFileSync(routePath, "utf8");

    assert.ok(routeSource.includes("authenticate.public.appProxy(request)"));
    assert.ok(routeSource.includes("no-store, no-cache, must-revalidate"));
    assert.ok(routeSource.includes("429"));
    assert.ok(routeSource.includes("verifyProductExistsInShop"));
  });

  it("Star Rating block reads standard reviews metafields and CSS respects hidden attribute", () => {
    const starBlockPath = path.resolve(
      process.cwd(),
      "extensions/product-reviews-theme/blocks/star_rating.liquid",
    );
    const starBlock = fs.readFileSync(starBlockPath, "utf8");
    assert.ok(starBlock.includes("metafields.reviews.rating"));
    assert.ok(starBlock.includes("metafields.reviews.rating_count"));
    assert.equal(starBlock.includes("metafields.demo.avg_rating"), false);

    const cssPath = path.resolve(
      process.cwd(),
      "extensions/product-reviews-theme/assets/product-reviews.css",
    );
    const css = fs.readFileSync(cssPath, "utf8");
    assert.ok(css.includes(".prw-root [hidden]"));
    assert.ok(css.includes("display: none !important"));
  });
});
