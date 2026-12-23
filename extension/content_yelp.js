(function () {
  if (window.__googYelpYelpLoaded) return;
  window.__googYelpYelpLoaded = true;

  let bannerEl = null;
  let activeTask = null;
  let cancelAutoSubmit = false;
  let yelpWriteHandled = false;
  let yelpNavHandled = false;

  function cleanText(el) {
    return el ? el.textContent.replace(/\s+/g, " ").trim() : "";
  }

  function hasBotOrCaptchaChallenge() {
    const bodyText = (document.body?.innerText || "").toLowerCase();
    if (
      bodyText.includes("unusual traffic") ||
      bodyText.includes("verify you are human") ||
      bodyText.includes("i'm not a robot")
    ) {
      return true;
    }
    return Boolean(
      document.querySelector(
        'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="captcha-delivery"]'
      )
    );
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
    const checkedRadio = root.querySelector(
      'input[type="radio"][name*="rating"]:checked, input[type="radio"]:checked'
    );
    if (checkedRadio && checkedRadio.value) {
      const val = parseInt(checkedRadio.value, 10);
      if (val >= 1 && val <= 5) return val;
    }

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
      ? new URL(bizLink.getAttribute("href"), location.origin).href.split("?")[0]
      : location.href.split("?")[0];

    return {
      place_name,
      place_address,
      category: ld?.category || "",
      rating: rating || 5,
      review_text,
      source_platform: "yelp",
      yelp_url,
      yelp_date: new Date().toISOString().slice(0, 10),
    };
  }

  function extractBizPage() {
    const ld = parseJsonLdBusiness();
    const place_name = ld?.place_name || cleanText(document.querySelector("h1"));
    const addressEl = document.querySelector("address, [data-testid='address']");
    const place_address = ld?.place_address || cleanText(addressEl);

    let rating = 0;
    let review_text = "";
    const reviewCards = document.querySelectorAll(
      '[data-testid="review-card"], ul li [class*="review"], section#reviews li'
    );
    for (const card of reviewCards) {
      const text = cleanText(card.querySelector("p[lang], span[lang], p"));
      const hasEdit =
        /edit review|update review|your review/i.test(card.textContent || "") ||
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
      source_platform: "yelp",
      yelp_posted: Boolean(review_text),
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
          source_platform: "yelp",
          yelp_posted: true,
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
    if (!document.body) return;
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

  // --- Incoming Cross-Post / Update flow (Google Maps / Hub -> Yelp) ---
  function setNativeTextareaValue(textarea, value) {
    const proto = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      "value"
    );
    if (proto && proto.set) {
      proto.set.call(textarea, value);
    } else {
      textarea.value = value;
    }
    textarea.focus();
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    textarea.dispatchEvent(new Event("change", { bubbles: true }));
    textarea.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true }));
  }

  function selectYelpRating(rating) {
    const target = String(rating || 5);
    const radio = document.querySelector(
      `input[type="radio"][name*="rating"][value="${target}"], input[type="radio"][value="${target}"]`
    );
    if (radio) {
      radio.click();
      return true;
    }
    const label = document.querySelector(
      `[aria-label*="${target} star" i], [data-rating="${target}"]`
    );
    if (label) {
      label.click();
      return true;
    }
    return false;
  }

  function findYelpSubmitButton() {
    const buttons = document.querySelectorAll('button, input[type="submit"]');
    for (const btn of buttons) {
      const label = (cleanText(btn) || btn.value || "").toLowerCase();
      if (
        label === "post review" ||
        label === "update review" ||
        label === "save" ||
        label === "post"
      ) {
        return btn;
      }
    }
    return null;
  }

  function handleIncomingYelpTask() {
    if (!activeTask || activeTask.target !== "yelp") return;
    const path = location.pathname;

    // 1. Write / Edit review page on Yelp
    if (path.startsWith("/writeareview")) {
      if (yelpWriteHandled) return;
      const textarea = document.querySelector("textarea");
      if (!textarea) return;

      if (hasBotOrCaptchaChallenge()) {
        yelpWriteHandled = true;
        showToastBanner(
          "Paused (Verification)",
          "Verification prompt detected on Yelp. Complete it manually before posting."
        );
        return;
      }

      yelpWriteHandled = true;
      const starSelected = selectYelpRating(activeTask.review.rating || 5);
      setNativeTextareaValue(textarea, activeTask.review.review_text || "");

      if (Array.isArray(activeTask.review.photos) && activeTask.review.photos.length) {
        GoogYelpShared.attachReviewPhotos(activeTask.review.photos).catch(() => {});
      }

      setTimeout(() => {
        const submitBtn = findYelpSubmitButton();
        if (submitBtn) {
          submitBtn.classList.add("goog-yelp-highlight-post");
          submitBtn.addEventListener("click", () => {
            chrome.runtime.sendMessage({
              type: "UPDATE_TASK_STATUS",
              reviewId: activeTask.review.id,
              target: "yelp",
              status: "posted",
              clearTask: true,
            });
          });
        }

        const confidence = Number(activeTask.review.match_confidence || 0);
        const threshold = Number(activeTask.threshold ?? 0.85);
        const confident = activeTask.directWriteUrl || confidence >= threshold;
        const canAuto =
          activeTask.mode === "auto" &&
          confident &&
          starSelected &&
          submitBtn &&
          !submitBtn.disabled;

        if (canAuto) {
          cancelAutoSubmit = false;
          showToastBanner(
            "Auto-Submitting to Yelp",
            `Filling <strong>${activeTask.review.place_name}</strong> (${activeTask.review.rating}★) in 1.5s…`,
            [
              {
                label: "Cancel Auto-Post",
                onClick: () => {
                  cancelAutoSubmit = true;
                  showToastBanner(
                    "Switched to Safe Mode",
                    "Auto-submit canceled. Click <strong>Post / Update Review</strong> manually."
                  );
                },
              },
            ]
          );
          setTimeout(() => {
            if (cancelAutoSubmit || hasBotOrCaptchaChallenge()) return;
            const freshBtn = findYelpSubmitButton();
            if (freshBtn && !freshBtn.disabled) {
              freshBtn.click();
              chrome.runtime.sendMessage({
                type: "UPDATE_TASK_STATUS",
                reviewId: activeTask.review.id,
                target: "yelp",
                status: "posted",
                clearTask: true,
              });
            }
          }, 1500);
          return;
        }

        showToastBanner(
          "Ready on Yelp",
          `Filled ${activeTask.review.rating}★ and your review text. Verify and click <strong>Post / Update Review</strong>.`,
          [
            {
              label: "Mark Yelp Posted",
              primary: true,
              onClick: () => {
                chrome.runtime.sendMessage({
                  type: "UPDATE_TASK_STATUS",
                  reviewId: activeTask.review.id,
                  target: "yelp",
                  status: "posted",
                  clearTask: true,
                });
                showToastBanner("Saved", "Marked as posted on Yelp.");
              },
            },
          ]
        );
      }, 350);
      return;
    }

    // 2. Business page (/biz/...): click Write or Edit Review
    if (path.startsWith("/biz/")) {
      if (yelpNavHandled) return;
      const writeOrEditLink = document.querySelector('a[href*="/writeareview/"]');
      if (writeOrEditLink) {
        yelpNavHandled = true;
        chrome.runtime.sendMessage({
          type: "UPDATE_TASK_STATUS",
          reviewId: activeTask.review.id,
          target: "yelp",
          status: "in_progress",
          yelp_url: location.href.split("?")[0],
        });
        writeOrEditLink.click();
      }
      return;
    }

    // 3. Yelp Search page (/search): pick matching business
    if (path.startsWith("/search")) {
      if (yelpNavHandled) return;
      const bizLinks = Array.from(
        document.querySelectorAll('a[href*="/biz/"]:not([href*="hrid="])')
      ).filter((a) => cleanText(a).length > 1 && a.querySelector("img") === null);

      const scored = [];
      const seenHrefs = new Set();
      for (const link of bizLinks) {
        const href = link.getAttribute("href")?.split("?")[0];
        if (!href || seenHrefs.has(href)) continue;
        seenHrefs.add(href);
        const container = link.closest("li, [data-testid='serp-ia-card']") || link.parentElement;
        const candName = cleanText(link).replace(/^\d+\.\s*/, "");
        const candAddr = cleanText(container);
        const score = GoogYelpShared.scorePlaceMatch(
          activeTask.review.place_name,
          activeTask.review.place_address,
          candName,
          candAddr
        );
        scored.push({ link, href, candName, score });
      }
      if (!scored.length) return;
      scored.sort((a, b) => b.score - a.score);
      const best = scored[0];
      const second = scored[1];
      const clearWinner =
        best.score >= 0.72 ||
        (scored.length === 1 && best.score >= 0.5) ||
        (best.score >= 0.6 && (!second || best.score - second.score >= 0.2));

      if (clearWinner) {
        yelpNavHandled = true;
        chrome.runtime.sendMessage({
          type: "UPDATE_TASK_STATUS",
          reviewId: activeTask.review.id,
          target: "yelp",
          status: "in_progress",
          match_confidence: best.score,
          yelp_url: new URL(best.href, location.origin).href,
        });
        best.link.click();
      } else {
        yelpNavHandled = true;
        showToastBanner(
          "Pick Matching Yelp Business",
          `Multiple matches found for <strong>${activeTask.review.place_name}</strong>. Click the right place and I'll fill your review.`
        );
      }
    }
  }

  // --- Outgoing Yelp -> Google Maps capture hooks ---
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
        chrome.runtime.sendMessage({
          type: "START_CROSSPOST",
          target: "google",
          review,
        });
      });
      card.appendChild(btn);
    }
  }

  function setupWriteReviewHooks() {
    if (!location.pathname.startsWith("/writeareview")) return;
    if (activeTask && activeTask.target === "yelp") return;

    showToastBanner(
      "Ready to Cross-Post",
      "Write or edit your Yelp review, then cross-post to Google Maps (or post on Yelp to auto-sync).",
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
            chrome.runtime.sendMessage({
              type: "START_CROSSPOST",
              target: "google",
              review: { ...review, yelp_posted: true },
            });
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
                  ? "Saved to Extension & Local Hub (marks Maps update needed if edited)."
                  : "Saved to Extension queue (Local Hub offline)."
              );
            });
          },
        },
      ]
    );

    document.addEventListener(
      "click",
      (e) => {
        const btn = e.target.closest("button");
        if (!btn) return;
        const label = cleanText(btn).toLowerCase();
        if (label === "post review" || label === "update review" || label === "post") {
          const review = extractWriteReviewPage();
          if (review.place_name && review.review_text) {
            chrome.runtime.sendMessage({
              type: "CAPTURE_REVIEW",
              review: { ...review, yelp_posted: true },
            });
          }
        }
      },
      true
    );
  }

  function setupBizPageFloatingButton() {
    if (!location.pathname.startsWith("/biz/")) return;
    if (activeTask && activeTask.target === "yelp") return;
    const ctx = extractBizPage();
    if (!ctx.place_name) return;

    showToastBanner(
      ctx.place_name,
      ctx.review_text
        ? "Detected your Yelp review on this page."
        : "Open the extension popup to draft or sync a review for this place.",
      ctx.review_text
        ? [
            {
              label: "Sync / Update → Google Maps",
              primary: true,
              onClick: () => {
                chrome.runtime.sendMessage({
                  type: "START_CROSSPOST",
                  target: "google",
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

  chrome.runtime.sendMessage({ type: "GET_TAB_TASK" }, (res) => {
    if (!chrome.runtime.lastError && res?.task && res.task.target === "yelp") {
      activeTask = res.task;
      handleIncomingYelpTask();
      const obs = new MutationObserver(() => handleIncomingYelpTask());
      if (document.body) obs.observe(document.body, { childList: true, subtree: true });
      const timer = setInterval(() => {
        if (yelpWriteHandled) {
          clearInterval(timer);
          return;
        }
        handleIncomingYelpTask();
      }, 800);
      return;
    }

    if (location.pathname.startsWith("/writeareview")) {
      setupWriteReviewHooks();
    } else if (location.pathname.includes("user_details")) {
      attachProfileButtons();
      const obs = new MutationObserver(() => attachProfileButtons());
      obs.observe(document.body, { childList: true, subtree: true });
    } else if (location.pathname.startsWith("/biz/")) {
      setTimeout(setupBizPageFloatingButton, 900);
    }
  });
})();
