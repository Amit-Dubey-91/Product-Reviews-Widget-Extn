(() => {
  const MSG = {
    EMPTY: "No reviews yet. Be the first to write a review.",
    SUCCESS: "Thank you for your review! It will be published after approval.",
    ERROR: "Unable to submit your review. Please try again.",
    RATE_LIMIT: "Too many submissions. Please try again later.",
    LOAD_ERROR: "Unable to load reviews right now. Please try again later.",
    NAME_ERR: "Please enter a name between 2 and 80 characters.",
    RATING_ERR: "Please select a rating between 1 and 5 stars.",
    TEXT_ERR: "Please write a review between 10 and 1000 characters.",
  };

  const el = (tag, cls, txt) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (txt !== undefined) n.textContent = txt;
    return n;
  };

  const buildUrl = (rootUrl, proxyPath) => {
    const root = (rootUrl || "/").replace(/\/+$/, "");
    const raw = (proxyPath || "/apps/product-reviews").trim();
    return `${root}${raw.startsWith("/") ? raw : `/${raw}`}`;
  };

  const fmtDate = (iso) => {
    try {
      const d = new Date(iso);
      return Number.isNaN(d.getTime())
        ? ""
        : new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" }).format(d);
    } catch {
      return "";
    }
  };

  const makeStars = (val) => {
    const wrap = el("div", "prw-stars");
    const n = Math.max(0, Math.min(5, Math.round(Number(val) || 0)));
    wrap.setAttribute("aria-label", `${n} out of 5 stars`);
    for (let i = 1; i <= 5; i += 1) {
      const s = el("span", i <= n ? "prw-star is-filled" : "prw-star", "\u2605");
      s.setAttribute("aria-hidden", "true");
      wrap.appendChild(s);
    }
    return wrap;
  };

  const makeReviewItem = (r) => {
    const li = el("li", "prw-item");
    const hdr = el("div", "prw-item-header");
    const meta = el("div", "prw-item-meta");
    meta.append(el("span", "prw-item-author", r.name || "Customer"), makeStars(r.rating));
    hdr.append(meta, el("span", "prw-item-date", fmtDate(r.createdAt)));
    li.append(hdr, el("p", "prw-item-text", r.text || ""));
    return li;
  };

  const setStatus = (node, msg, type) => {
    if (!node) return;
    node.textContent = msg || "";
    node.classList.remove("is-success", "is-error");
    if (type === "success") node.classList.add("is-success");
    if (type === "error") node.classList.add("is-error");
    node.hidden = !msg;
  };

  function initWidget(root) {
    if (!root || root.dataset.prwInitialized === "true") return;
    root.dataset.prwInitialized = "true";
    const productId = root.dataset.productId;
    if (!productId) return;

    const endpoint = buildUrl(root.dataset.rootUrl, root.dataset.proxyPath);
    const perPage = Math.max(1, Math.min(20, Number.parseInt(root.dataset.perPage || "5", 10) || 5));
    const emptyMsg = root.dataset.emptyMessage || MSG.EMPTY;

    const q = (s) => root.querySelector(`[data-prw-${s}]`);
    const sumStars = q("summary-stars"), avgEl = q("average"), cntEl = q("count");
    const togBtn = q("toggle-form"), panel = q("form-panel"), form = q("form");
    const cancelBtn = q("cancel"), subBtn = q("submit"), fStatus = q("form-status");
    const rInput = q("rating-input"), sPicker = q("star-picker");
    const starBtns = Array.from(root.querySelectorAll("[data-prw-star-value]"));
    const lStatus = q("list-status"), lBox = q("list-container"), loadEl = q("loading");
    const emptyEl = q("empty"), listEl = q("list"), pageEl = q("pagination"), moreBtn = q("load-more");

    let page = 1, loading = false, submitting = false;

    const updateSummary = (avg, count) => {
      if (sumStars) {
        const rounded = count > 0 ? Math.round(avg) : 0;
        sumStars.setAttribute("aria-label", count > 0 ? `${avg} out of 5 stars` : "No ratings yet");
        sumStars.querySelectorAll(".prw-star").forEach((sp, i) => sp.classList.toggle("is-filled", count > 0 && i < rounded));
      }
      if (avgEl) avgEl.textContent = count > 0 ? `${Number(avg).toFixed(1)} / 5` : "0.0 / 5";
      if (cntEl) cntEl.textContent = `(${count} ${count === 1 ? "review" : "reviews"})`;
    };

    const setRating = (val) => {
      const n = Number.parseInt(String(val || ""), 10);
      const valid = Number.isInteger(n) && n >= 1 && n <= 5;
      if (rInput) rInput.value = valid ? String(n) : "";
      starBtns.forEach((btn, idx) => {
        const v = idx + 1;
        const checked = valid && v === n;
        btn.classList.toggle("is-active", valid && v <= n);
        btn.setAttribute("aria-checked", checked ? "true" : "false");
        btn.setAttribute("tabindex", valid ? (checked ? "0" : "-1") : idx === 0 ? "0" : "-1");
      });
    };

    const setExpanded = (open) => {
      if (!panel || !togBtn) return;
      panel.hidden = !open;
      togBtn.setAttribute("aria-expanded", open ? "true" : "false");
      if (open) form?.querySelector('input[name="name"]')?.focus();
    };

    async function fetchReviews(targetPage, append) {
      if (loading) return;
      loading = true;
      setStatus(lStatus, "");
      lBox?.setAttribute("aria-busy", "true");
      if (loadEl && !append) loadEl.hidden = false;
      if (moreBtn) moreBtn.disabled = true;

      try {
        const url = new URL(endpoint, window.location.origin);
        url.searchParams.set("productId", productId);
        url.searchParams.set("page", String(targetPage));
        url.searchParams.set("limit", String(perPage));

        const res = await fetch(url.toString(), { method: "GET", headers: { Accept: "application/json" } });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.success) throw new Error(data?.message || MSG.LOAD_ERROR);

        updateSummary(data.averageRating || 0, data.reviewCount || 0);
        const items = Array.isArray(data.reviews) ? data.reviews : [];
        if (!append && listEl) listEl.textContent = "";
        items.forEach((r) => listEl?.appendChild(makeReviewItem(r)));

        const total = listEl ? listEl.children.length : 0;
        if (emptyEl) {
          emptyEl.textContent = emptyMsg;
          emptyEl.hidden = total > 0;
        }
        if (pageEl) pageEl.hidden = !data.pagination?.hasMore;
        page = targetPage;
      } catch {
        setStatus(lStatus, MSG.LOAD_ERROR, "error");
      } finally {
        loading = false;
        lBox?.setAttribute("aria-busy", "false");
        if (loadEl) loadEl.hidden = true;
        if (moreBtn) moreBtn.disabled = false;
      }
    }

    togBtn?.addEventListener("click", () => setExpanded(togBtn.getAttribute("aria-expanded") !== "true"));
    cancelBtn?.addEventListener("click", () => {
      setExpanded(false);
      setStatus(fStatus, "");
      togBtn?.focus();
    });

    sPicker?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-prw-star-value]");
      if (btn) setRating(btn.dataset.prwStarValue);
    });

    sPicker?.addEventListener("keydown", (e) => {
      const btn = e.target.closest("[data-prw-star-value]");
      if (!btn) return;
      const cur = Number.parseInt(btn.dataset.prwStarValue || "1", 10);
      let next = null;
      if (e.key === "ArrowRight" || e.key === "ArrowUp") next = Math.min(5, cur + 1);
      else if (e.key === "ArrowLeft" || e.key === "ArrowDown") next = Math.max(1, cur - 1);
      else if (e.key === " " || e.key === "Enter") {
        e.preventDefault();
        setRating(cur);
        return;
      }
      if (next !== null) {
        e.preventDefault();
        setRating(next);
        starBtns[next - 1]?.focus();
      }
    });

    moreBtn?.addEventListener("click", () => fetchReviews(page + 1, true));

    form?.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (submitting) return;
      setStatus(fStatus, "");

      const fd = new FormData(form);
      const name = String(fd.get("name") || "").trim();
      const rating = Number.parseInt(String(fd.get("rating") || "").trim(), 10);
      const text = String(fd.get("text") || "").trim();
      const website = String(fd.get("website") || "");

      if (name.length < 2 || name.length > 80) return setStatus(fStatus, MSG.NAME_ERR, "error");
      if (!Number.isInteger(rating) || rating < 1 || rating > 5) return setStatus(fStatus, MSG.RATING_ERR, "error");
      if (text.length < 10 || text.length > 1000) return setStatus(fStatus, MSG.TEXT_ERR, "error");

      submitting = true;
      if (subBtn) {
        subBtn.disabled = true;
        subBtn.textContent = "Submitting...";
      }

      try {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ productId, name, rating, text, website }),
        });
        const data = await res.json().catch(() => null);
        if (res.status === 429) {
          setStatus(fStatus, data?.message || MSG.RATE_LIMIT, "error");
          return;
        }
        if (!res.ok || !data?.success) {
          setStatus(fStatus, data?.message || MSG.ERROR, "error");
          return;
        }
        form.reset();
        setRating("");
        setStatus(fStatus, data.message || MSG.SUCCESS, "success");
      } catch {
        setStatus(fStatus, MSG.ERROR, "error");
      } finally {
        submitting = false;
        if (subBtn) {
          subBtn.disabled = false;
          subBtn.textContent = "Submit review";
        }
      }
    });

    fetchReviews(1, false);
  }

  const initAll = (c = document) => c.querySelectorAll("[data-prw-root]").forEach(initWidget);
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => initAll());
  else initAll();
  document.addEventListener("shopify:section:load", (e) => initAll(e.target || document));
})();
