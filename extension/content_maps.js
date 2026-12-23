(function () {
  if (window.__googYelpMapsLoaded) return;
  window.__googYelpMapsLoaded = true;

  const isTopFrame = window === window.top;
  let activeTask = null;
  let bannerEl = null;
  let cancelAutoSubmit = false;
  let composerHandled = false;
  let searchHandled = false;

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
        'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], #captcha-form'
      )
    );
  }

  function showBanner(title, message, actions = []) {
    if (!document.body) return;
    if (!bannerEl) {
      bannerEl = document.createElement("div");
      bannerEl.className = "goog-yelp-banner";
      document.body.appendChild(bannerEl);
    }
    bannerEl.innerHTML = `
      <div class="goog-yelp-banner-title">
        <span><span class="goog-yelp-pill">Goog-Yelp</span> ${title}</span>
        <button class="goog-yelp-btn" data-gy-dismiss="1">✕</button>
      </div>
      <div>${message}</div>
      <div class="goog-yelp-banner-actions"></div>
    `;
    const row = bannerEl.querySelector(".goog-yelp-banner-actions");
    for (const act of actions) {
      const btn = document.createElement("button");
      btn.className = `goog-yelp-btn ${act.primary ? "goog-yelp-btn-primary" : ""}`;
      btn.textContent = act.label;
      btn.addEventListener("click", act.onClick);
      row.appendChild(btn);
    }
    bannerEl.querySelector("[data-gy-dismiss]").addEventListener("click", () => {
      bannerEl.remove();
      bannerEl = null;
    });
  }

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

  function findStarButton(rating) {
    const target = String(rating);
    const candidates = document.querySelectorAll(
      '[role="radio"], button[aria-label*="star" i], div[aria-label*="star" i], span[aria-label*="star" i], [data-rating]'
    );
    for (const el of candidates) {
      if (el.getAttribute("data-rating") === target) return el;
      const label = (el.getAttribute("aria-label") || "").toLowerCase();
      if (
        label.startsWith(`${target} star`) ||
        label.includes(` ${target} star`) ||
        label === target
      ) {
        return el;
      }
    }
    return null;
  }

  function findPostButton() {
    const buttons = document.querySelectorAll('button, [role="button"]');
    for (const btn of buttons) {
      const label = cleanText(btn).toLowerCase();
      const aria = (btn.getAttribute("aria-label") || "").toLowerCase();
      if (
        label === "post" ||
        aria === "post" ||
        label === "save" ||
        label === "update"
      ) {
        return btn;
      }
    }
    return null;
  }

  function isButtonDisabled(btn) {
    if (!btn) return true;
    return (
      btn.disabled ||
      btn.getAttribute("aria-disabled") === "true" ||
      btn.classList.contains("disabled")
    );
  }

  function detectReviewComposer() {
    const textarea = document.querySelector("textarea");
    const hasStars = Boolean(findStarButton(5) || findStarButton(1));
    if (textarea && hasStars) {
      return { textarea };
    }
    return null;
  }

  function fillReviewComposer(task) {
    if (composerHandled) return true;
    const composer = detectReviewComposer();
    if (!composer) return false;

    if (hasBotOrCaptchaChallenge()) {
      composerHandled = true;
      showBanner(
        "Paused (Verification)",
        "A verification prompt was detected. Complete it manually and review before posting."
      );
      return true;
    }

    const starBtn = findStarButton(task.review.rating || 5);
    if (starBtn) {
      starBtn.click();
    }

    setNativeTextareaValue(composer.textarea, task.review.review_text || "");
    composerHandled = true;

    if (Array.isArray(task.review.photos) && task.review.photos.length) {
      GoogYelpShared.attachReviewPhotos(task.review.photos).catch(() => {});
    }

    setTimeout(() => {
      const postBtn = findPostButton();
      if (postBtn) {
        postBtn.classList.add("goog-yelp-highlight-post");
        postBtn.addEventListener("click", () => {
          chrome.runtime.sendMessage({
            type: "UPDATE_TASK_STATUS",
            reviewId: task.review.id,
            target: "google",
            status: "posted",
            clearTask: true,
          });
        });
      }

      const confidence = Number(task.review.match_confidence || 0);
      const threshold = Number(task.threshold ?? 0.85);
      const confidentEnough = task.directWriteUrl || confidence >= threshold;
      const canAuto =
        task.mode === "auto" &&
        confidentEnough &&
        Boolean(starBtn) &&
        postBtn &&
        !isButtonDisabled(postBtn);

      if (canAuto) {
        cancelAutoSubmit = false;
        showBanner(
          "Auto-Submitting in 1.5s",
          `Matched <strong>${task.review.place_name}</strong> (${
            task.directWriteUrl ? "direct link" : `${Math.round(confidence * 100)}%`
          }) and filled ${task.review.rating}★.`,
          [
            {
              label: "Cancel Auto-Post",
              onClick: () => {
                cancelAutoSubmit = true;
                showBanner(
                  "Switched to Safe Mode",
                  "Auto-submit canceled. Verify your review and click <strong>Post</strong> manually.",
                  [
                    {
                      label: "Mark Posted",
                      primary: true,
                      onClick: () =>
                        chrome.runtime.sendMessage({
                          type: "UPDATE_TASK_STATUS",
                          reviewId: task.review.id,
                          target: "google",
                          status: "posted",
                          clearTask: true,
                        }),
                    },
                  ]
                );
              },
            },
          ]
        );

        setTimeout(() => {
          if (cancelAutoSubmit || hasBotOrCaptchaChallenge()) return;
          const freshPostBtn = findPostButton();
          if (freshPostBtn && !isButtonDisabled(freshPostBtn)) {
            freshPostBtn.click();
            chrome.runtime.sendMessage({
              type: "UPDATE_TASK_STATUS",
              reviewId: task.review.id,
              target: "google",
              status: "posted",
              clearTask: true,
            });
            showBanner(
              "Review Posted",
              `Synced <strong>${task.review.place_name}</strong> on Google Maps.`
            );
          }
        }, 1500);
        return;
      }

      const reason =
        task.mode === "auto" && !confidentEnough
          ? `Match confidence (${Math.round(confidence * 100)}%) is below auto-submit threshold (${Math.round(threshold * 100)}%), so paused in Safe mode.`
          : `Filled ${task.review.rating}★ and review text.`;

      showBanner(
        "Ready to Post / Update",
        `${reason} Verify the place and click <strong>Post</strong>.`,
        [
          {
            label: "Mark Posted",
            primary: true,
            onClick: () => {
              chrome.runtime.sendMessage({
                type: "UPDATE_TASK_STATUS",
                reviewId: task.review.id,
                target: "google",
                status: "posted",
                clearTask: true,
              });
              showBanner("Saved", "Marked as posted in your review log.");
            },
          },
        ]
      );
    }, 350);

    return true;
  }

  function findWriteOrEditReviewButton() {
    const candidates = document.querySelectorAll(
      'button[aria-label*="Write a review" i], button[aria-label*="Edit your review" i], button[data-value*="Write a review" i], button'
    );
    for (const btn of candidates) {
      const label = cleanText(btn).toLowerCase();
      const aria = (btn.getAttribute("aria-label") || "").toLowerCase();
      if (
        label === "write a review" ||
        label === "edit your review" ||
        aria.includes("write a review") ||
        aria.includes("edit your review")
      ) {
        return btn;
      }
    }
    return null;
  }

  function handleSearchResults(task) {
    if (searchHandled || !isTopFrame) return;

    const writeOrEditBtn = findWriteOrEditReviewButton();
    if (writeOrEditBtn) {
      searchHandled = true;
      const h1 = cleanText(document.querySelector("h1"));
      if (h1 && !task.review.match_confidence) {
        const addrEl = document.querySelector(
          'button[data-item-id="address"], [data-tooltip="Copy address"]'
        );
        const candAddr = cleanText(addrEl);
        task.review.match_confidence = GoogYelpShared.scorePlaceMatch(
          task.review.place_name,
          task.review.place_address,
          h1,
          candAddr
        );
      }
      writeOrEditBtn.click();
      return;
    }

    const resultLinks = Array.from(document.querySelectorAll("a.hfpxzc"));
    if (!resultLinks.length) return;

    const scored = resultLinks.map((link) => {
      const container = link.closest('[role="article"], div.Nv2PK') || link.parentElement;
      const candName =
        link.getAttribute("aria-label") || cleanText(container?.querySelector(".qBF1Pd"));
      const candAddr = cleanText(container);
      const score = GoogYelpShared.scorePlaceMatch(
        task.review.place_name,
        task.review.place_address,
        candName,
        candAddr
      );
      return { link, candName, score };
    });
    scored.sort((a, b) => b.score - a.score);

    const best = scored[0];
    const second = scored[1];
    const clearWinner =
      best &&
      (best.score >= 0.72 ||
        (scored.length === 1 && best.score >= 0.5) ||
        (best.score >= 0.6 && (!second || best.score - second.score >= 0.2)));

    if (clearWinner) {
      searchHandled = true;
      task.review.match_confidence = best.score;
      chrome.runtime.sendMessage({
        type: "UPDATE_TASK_STATUS",
        reviewId: task.review.id,
        target: "google",
        status: "in_progress",
        match_confidence: best.score,
      });
      best.link.click();
    } else if (best) {
      searchHandled = true;
      showBanner(
        "Pick Matching Place",
        `Multiple Google Maps matches found for <strong>${task.review.place_name}</strong>. Click the right place and I'll open &amp; fill the review.`
      );
    }
  }

  // --- Google Maps -> Yelp extraction (Contributions / Reviews & Place panels) ---
  function extractRatingFromMapsCard(root) {
    const starEl = root.querySelector(
      '[role="img"][aria-label*="star" i], span[aria-label*="star" i]'
    );
    if (starEl) {
      const m = starEl.getAttribute("aria-label")?.match(/(\d+(?:\.\d+)?)\s*star/i);
      if (m) {
        const val = Math.round(parseFloat(m[1]));
        if (val >= 1 && val <= 5) return val;
      }
    }
    const checkedStar = root.querySelector(
      '[role="radio"][aria-checked="true"][aria-label*="star" i]'
    );
    if (checkedStar) {
      const m = checkedStar.getAttribute("aria-label")?.match(/(\d+)\s*star/i);
      if (m) return parseInt(m[1], 10);
    }
    return 5;
  }

  function extractMapsContribReviews() {
    const results = [];
    const cards = document.querySelectorAll('div[data-review-id], div.jftiEf');
    const seen = new Set();

    for (const card of cards) {
      const titleEl = card.querySelector('.d4r55, button[jsaction*="place"] div, a[href*="/maps/place/"]');
      const place_name = cleanText(titleEl);
      if (!place_name) continue;

      const addrEl = card.querySelector('.RfnDt, .fontBodySmall');
      const place_address = cleanText(addrEl);
      const rating = extractRatingFromMapsCard(card);
      const textEl = card.querySelector('.wiI7pd, span[jsname]');
      const review_text = cleanText(textEl);
      if (!review_text) continue;

      const reviewId = card.getAttribute("data-review-id") || "";
      const key = reviewId || `${place_name}|${review_text.slice(0, 40)}`;
      if (seen.has(key)) continue;
      seen.add(key);

      results.push({
        card,
        review: {
          place_name,
          place_address,
          rating,
          review_text,
          source_platform: "google",
          google_posted: true,
          google_review_id: reviewId,
          google_maps_url: GoogYelpShared.buildGoogleMapsSearchUrl(
            place_name,
            place_address
          ),
          google_date: new Date().toISOString().slice(0, 10),
        },
      });
    }
    return results;
  }

  function extractMapsPlaceContext() {
    if (location.pathname.includes("/contrib/")) {
      const list = extractMapsContribReviews().map((x) => x.review);
      return { pageType: "maps_contrib", reviews: list, review: list[0] || null };
    }

    const place_name = cleanText(document.querySelector("h1.DUwDvf, h1"));
    const addrEl = document.querySelector(
      'button[data-item-id="address"], [data-tooltip="Copy address"]'
    );
    const place_address = cleanText(addrEl);

    const composer = detectReviewComposer();
    if (composer) {
      return {
        pageType: "maps_composer",
        review: {
          place_name,
          place_address,
          rating: extractRatingFromMapsCard(document),
          review_text: composer.textarea.value.trim(),
          source_platform: "google",
          google_posted: true,
          google_maps_url: location.href.split("?")[0],
          google_date: new Date().toISOString().slice(0, 10),
        },
      };
    }

    // Look for "Your review" card on a place panel
    const ownReviewCard = Array.from(document.querySelectorAll('div[data-review-id], div.jftiEf')).find(
      (c) => /your review|edit your review/i.test(c.textContent || "")
    );
    const review_text = ownReviewCard
      ? cleanText(ownReviewCard.querySelector(".wiI7pd"))
      : "";
    const rating = ownReviewCard ? extractRatingFromMapsCard(ownReviewCard) : 5;

    return {
      pageType: place_name ? "maps_place" : "other",
      review: place_name
        ? {
            place_name,
            place_address,
            rating,
            review_text,
            source_platform: "google",
            google_posted: Boolean(review_text),
            google_maps_url: location.href.split("?")[0],
            google_date: new Date().toISOString().slice(0, 10),
          }
        : null,
    };
  }

  function attachMapsContribButtons() {
    if (!isTopFrame || !location.pathname.includes("/contrib/")) return;
    const items = extractMapsContribReviews();
    for (const { card, review } of items) {
      if (card.querySelector(".goog-yelp-inline-btn")) continue;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "goog-yelp-inline-btn";
      btn.textContent = "Cross-Post → Yelp";
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        chrome.runtime.sendMessage({
          type: "START_CROSSPOST",
          target: "yelp",
          review,
        });
      });
      card.appendChild(btn);
    }
  }

  function setupOutgoingMapsHooks() {
    if (location.pathname.includes("/contrib/")) {
      attachMapsContribButtons();
      const obs = new MutationObserver(() => attachMapsContribButtons());
      if (document.body) obs.observe(document.body, { childList: true, subtree: true });
    }

    // Auto-capture when user clicks Post/Save/Update in Google Maps review composer
    document.addEventListener(
      "click",
      (e) => {
        const btn = e.target.closest('button, [role="button"]');
        if (!btn) return;
        const label = cleanText(btn).toLowerCase();
        if (label === "post" || label === "save" || label === "update") {
          const ctx = extractMapsPlaceContext();
          if (ctx.review && ctx.review.place_name && ctx.review.review_text) {
            chrome.runtime.sendMessage({
              type: "CAPTURE_REVIEW",
              review: { ...ctx.review, source_platform: "google", google_posted: true },
            });
          }
        }
      },
      true
    );
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "EXTRACT_MAPS_CONTEXT" && isTopFrame) {
      sendResponse(extractMapsPlaceContext());
      return true;
    }
    if (msg?.type === "EXTRACT_ALL_MAPS_REVIEWS" && isTopFrame) {
      const reviews = extractMapsContribReviews().map((x) => x.review);
      sendResponse({ reviews });
      return true;
    }
    return false;
  });

  function tick() {
    if (!activeTask) return;
    if (fillReviewComposer(activeTask)) return;
    if (isTopFrame) {
      handleSearchResults(activeTask);
    }
  }

  chrome.runtime.sendMessage({ type: "GET_TAB_TASK" }, (res) => {
    if (!chrome.runtime.lastError && res?.task && res.task.target !== "yelp") {
      activeTask = res.task;

      if (isTopFrame && !detectReviewComposer()) {
        showBanner(
          "Cross-Posting",
          `Looking up <strong>${activeTask.review.place_name}</strong> on Google Maps…`
        );
      }

      tick();
      const observer = new MutationObserver(() => tick());
      if (document.body) {
        observer.observe(document.body, { childList: true, subtree: true });
      }
      const interval = setInterval(() => {
        if (composerHandled) {
          clearInterval(interval);
          return;
        }
        tick();
      }, 800);
      return;
    }

    setupOutgoingMapsHooks();
  });
})();
