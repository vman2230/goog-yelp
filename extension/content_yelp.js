(function () {
  if (window.__googYelpYelpLoaded) return;
  window.__googYelpYelpLoaded = true;

  let bannerEl = null;

  function cleanText(el) {
    return el ? el.textContent.replace(/\s+/g, " ").trim() : "";
  }

  function parseJsonLdBusiness() {
    const scripts = document.querySelectorAll('script[type="application/ld+json"]');
    for (const s of scripts) {
      try {
        const data = JSON.parse(s.textContent);
        const items = Array.isArray(data) ? data : [data];
        for (const item of items) {
          if (!item || typeof item !== "object") continue;
          if (item.name && item.address) {
            const addr = item.address;
            const addrStr =
              typeof addr === "string"
                ? addr
                : [
                    addr.streetAddress,
                    addr.addressLocality,
                    addr.addressRegion,
                    addr.postalCode,
                  ]
                    .filter(Boolean)
                    .join(", ");
            const rawType = Array.isArray(item["@type"])
              ? item["@type"][0]
              : item["@type"];
            return {
              place_name: String(item.name).trim(),
              place_address: addrStr.trim(),
              category: rawType ? String(rawType) : "",
            };
          }
        }
      } catch {
        // Ignore malformed JSON-LD blocks
      }
    }
    return null;
  }

  function extractRatingFromContainer(root) {
    // 1. Checked radio input (writeareview page)
    const checkedRadio = root.querySelector(
      'input[type="radio"][name*="rating"]:checked, input[type="radio"]:checked'
    );
    if (checkedRadio && checkedRadio.value) {
      const val = parseInt(checkedRadio.value, 10);
      if (val >= 1 && val <= 5) return val;
    }

    // 2. Aria-label on star rating element ("5 star rating", "4.0 star rating")
    const starEl = root.querySelector(
      '[role="img"][aria-label*="star rating" i], [aria-label*="star rating" i]'
    );
    if (starEl) {
      const match = starEl.getAttribute("aria-label")?.match(/(\d+(?:\.\d+)?)\s*star/i);
      if (match) {
        const val = Math.round(parseFloat(match[1]));
        if (val >= 1 && val <= 5) return val;
      }
    }
    return 0;
  }

  function extractWriteReviewPage() {
    const ld = parseJsonLdBusiness();
    const h1 =
      document.querySelector("h1") ||
      document.querySelector('a[href*="/biz/"] h2, a[href*="/biz/"]');
    const place_name = ld?.place_name || cleanText(h1);
    const addressEl = document.querySelector("address, [data-testid='address']");
    const place_address = ld?.place_address || cleanText(addressEl);

    const textarea = document.querySelector("textarea");
    const review_text = textarea ? textarea.value.trim() : "";
    const rating = extractRatingFromContainer(document);

    const bizLink = document.querySelector('a[href*="/biz/"]');
    const yelp_url = bizLink
      ? new URL(bizLink.getAttribute("href"), location.origin).href
      : location.href;

    return {
      place_name,
      place_address,
      category: ld?.category || "",
      rating: rating || 5,
      review_text,
      yelp_url,
      yelp_date: new Date().toISOString().slice(0, 10),
    };
  }

  function extractBizPage() {
    const ld = parseJsonLdBusiness();
    const place_name = ld?.place_name || cleanText(document.querySelector("h1"));
    const addressEl = document.querySelector("address, [data-testid='address']");
    const place_address = ld?.place_address || cleanText(addressEl);

    // Look for a highlighted/user's own review block if visible on the page
    let rating = 0;
    let review_text = "";
    const reviewCards = document.querySelectorAll(
      '[data-testid="review-card"], ul li [class*="review"], section#reviews li'
    );
    for (const card of reviewCards) {
      const text = cleanText(card.querySelector("p[lang], span[lang], p"));
      const hasEdit =
        /edit review|your review/i.test(card.textContent || "") ||
        Boolean(card.querySelector('a[href*="/writeareview/"]'));
      if (hasEdit && text) {
        review_text = text;
        rating = extractRatingFromContainer(card) || 5;
        break;
      }
    }

    return {
      place_name,
      place_address,
      category: ld?.category || "",
      rating: rating || 5,
      review_text,
      yelp_url: location.href.split("?")[0],
      yelp_date: new Date().toISOString().slice(0, 10),
    };
  }

  function extractProfileReviews() {
    const results = [];
    const cards = document.querySelectorAll(
      'li[class*="review"], div[class*="review-list"] > div, [data-testid="review-card"]'
    );
    const seen = new Set();

    for (const card of cards) {
      const bizAnchor = card.querySelector('a[href*="/biz/"]');
      if (!bizAnchor) continue;
      const place_name = cleanText(bizAnchor);
      if (!place_name) continue;

      const yelp_url = new URL(bizAnchor.getAttribute("href"), location.origin).href.split(
        "?"
      )[0];
      const addrEl = card.querySelector("address, [class*='address']");
      const place_address = cleanText(addrEl);
      const rating = extractRatingFromContainer(card) || 5;

      // Pick longest paragraph inside card as review text
      let review_text = "";
      for (const p of card.querySelectorAll("p, span[lang]")) {
        const txt = cleanText(p);
        if (txt.length > review_text.length && txt !== place_name && txt !== place_address) {
          review_text = txt;
        }
      }
      if (!review_text) continue;

      const dateEl = card.querySelector("span[class*='date'], time");
      const yelp_date = cleanText(dateEl);

      const key = `${yelp_url}|${review_text.slice(0, 40)}`;
      if (seen.has(key)) continue;
      seen.add(key);

      results.push({
        card,
        review: {
          place_name,
          place_address,
          rating,
          review_text,
          yelp_url,
          yelp_date,
        },
      });
    }
    return results;
  }

  function extractCurrentContext() {
    const path = location.pathname;
    if (path.startsWith("/writeareview")) {
      return { pageType: "writeareview", review: extractWriteReviewPage() };
    }
    if (path.startsWith("/biz/")) {
      return { pageType: "biz", review: extractBizPage() };
    }
    if (path.includes("user_details")) {
      const list = extractProfileReviews().map((x) => x.review);
      return { pageType: "profile", reviews: list, review: list[0] || null };
    }
    return { pageType: "other", review: null };
  }

  function showToastBanner(title, bodyHtml, actions = []) {
    if (!bannerEl) {
      bannerEl = document.createElement("div");
      bannerEl.className = "goog-yelp-banner";
      document.body.appendChild(bannerEl);
    }
    bannerEl.innerHTML = `
      <div class="goog-yelp-banner-title">
        <span><span class="goog-yelp-pill">Goog-Yelp</span> ${title}</span>
        <button class="goog-yelp-btn" data-gy-close="1" title="Hide">✕</button>
      </div>
      <div>${bodyHtml}</div>
      <div class="goog-yelp-banner-actions"></div>
    `;
    const actionsRow = bannerEl.querySelector(".goog-yelp-banner-actions");
    for (const act of actions) {
      const btn = document.createElement("button");
      btn.className = `goog-yelp-btn ${act.primary ? "goog-yelp-btn-primary" : ""}`;
      btn.textContent = act.label;
      btn.addEventListener("click", act.onClick);
      actionsRow.appendChild(btn);
    }
    bannerEl.querySelector("[data-gy-close]").addEventListener("click", () => {
      bannerEl.remove();
      bannerEl = null;
    });
  }

  function attachProfileButtons() {
    const items = extractProfileReviews();
    for (const { card, review } of items) {
      if (card.querySelector(".goog-yelp-inline-btn")) continue;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "goog-yelp-inline-btn";
      btn.textContent = "Cross-Post → Google Maps";
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        chrome.runtime.sendMessage({ type: "START_CROSSPOST", review });
      });
      card.appendChild(btn);
    }
  }

  function setupWriteReviewHooks() {
    if (!location.pathname.startsWith("/writeareview")) return;

    showToastBanner(
      "Ready to Cross-Post",
      "Write your Yelp review, then click below (or post on Yelp to auto-save).",
      [
        {
          label: "Cross-Post → Google Maps",
          primary: true,
          onClick: () => {
            const review = extractWriteReviewPage();
            if (!review.review_text) {
              alert("Please write your review text first.");
              return;
            }
            chrome.runtime.sendMessage({ type: "START_CROSSPOST", review });
          },
        },
        {
          label: "Save to Queue",
          onClick: () => {
            const review = extractWriteReviewPage();
            chrome.runtime.sendMessage({ type: "CAPTURE_REVIEW", review }, (res) => {
              showToastBanner(
                "Saved",
                res?.synced
                  ? "Saved to Extension & Local Hub."
                  : "Saved to Extension queue (Local Hub offline)."
              );
            });
          },
        },
      ]
    );

    // Auto-capture when user clicks Yelp's Post button
    document.addEventListener(
      "click",
      (e) => {
        const btn = e.target.closest("button");
        if (!btn) return;
        const label = cleanText(btn).toLowerCase();
        if (label === "post review" || label === "post") {
          const review = extractWriteReviewPage();
          if (review.place_name && review.review_text) {
            chrome.runtime.sendMessage({ type: "CAPTURE_REVIEW", review });
          }
        }
      },
      true
    );
  }

  function setupBizPageFloatingButton() {
    if (!location.pathname.startsWith("/biz/")) return;
    const ctx = extractBizPage();
    if (!ctx.place_name) return;

    showToastBanner(
      ctx.place_name,
      ctx.review_text
        ? "Detected your Yelp review on this page."
        : "Open the extension popup to paste or cross-post your review for this place.",
      ctx.review_text
        ? [
            {
              label: "Cross-Post → Google Maps",
              primary: true,
              onClick: () => {
                chrome.runtime.sendMessage({
                  type: "START_CROSSPOST",
                  review: extractBizPage(),
                });
              },
            },
          ]
        : []
    );
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "EXTRACT_YELP_CONTEXT") {
      sendResponse(extractCurrentContext());
      return true;
    }
    if (msg?.type === "EXTRACT_ALL_PROFILE_REVIEWS") {
      const reviews = extractProfileReviews().map((x) => x.review);
      sendResponse({ reviews });
      return true;
    }
    return false;
  });

  if (location.pathname.startsWith("/writeareview")) {
    setupWriteReviewHooks();
  } else if (location.pathname.includes("user_details")) {
    attachProfileButtons();
    const obs = new MutationObserver(() => attachProfileButtons());
    obs.observe(document.body, { childList: true, subtree: true });
  } else if (location.pathname.startsWith("/biz/")) {
    setTimeout(setupBizPageFloatingButton, 900);
  }
})();
