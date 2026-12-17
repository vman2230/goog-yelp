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
      if (label === "post" || aria === "post") {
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

    setTimeout(() => {
      const postBtn = findPostButton();
      if (postBtn) {
        postBtn.classList.add("goog-yelp-highlight-post");
        postBtn.addEventListener("click", () => {
          chrome.runtime.sendMessage({
            type: "UPDATE_TASK_STATUS",
            reviewId: task.review.id,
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
              status: "posted",
              clearTask: true,
            });
            showBanner(
              "Review Posted",
              `Cross-posted <strong>${task.review.place_name}</strong> to Google Maps.`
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
        "Ready to Post",
        `${reason} Verify the place and click <strong>Post</strong>.`,
        [
          {
            label: "Mark Posted",
            primary: true,
            onClick: () => {
              chrome.runtime.sendMessage({
                type: "UPDATE_TASK_STATUS",
                reviewId: task.review.id,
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

  function findWriteReviewButton() {
    const candidates = document.querySelectorAll(
      'button[aria-label*="Write a review" i], button[data-value*="Write a review" i], button'
    );
    for (const btn of candidates) {
      const label = cleanText(btn).toLowerCase();
      const aria = (btn.getAttribute("aria-label") || "").toLowerCase();
      if (label === "write a review" || aria.includes("write a review")) {
        return btn;
      }
    }
    return null;
  }

  function handleSearchResults(task) {
    if (searchHandled || !isTopFrame) return;

    // If a place panel is already open, click Write a review
    const writeBtn = findWriteReviewButton();
    if (writeBtn) {
      searchHandled = true;
      // Score opened place heading if available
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
      writeBtn.click();
      return;
    }

    // Otherwise check search results feed
    const resultLinks = Array.from(document.querySelectorAll("a.hfpxzc"));
    if (!resultLinks.length) return;

    const scored = resultLinks.map((link) => {
      const container = link.closest('[role="article"], div.Nv2PK') || link.parentElement;
      const candName = link.getAttribute("aria-label") || cleanText(container?.querySelector(".qBF1Pd"));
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

  function tick() {
    if (!activeTask) return;
    if (fillReviewComposer(activeTask)) return;
    if (isTopFrame) {
      handleSearchResults(activeTask);
    }
  }

  chrome.runtime.sendMessage({ type: "GET_TAB_TASK" }, (res) => {
    if (chrome.runtime.lastError || !res?.task) return;
    activeTask = res.task;

    // Top frame shows initial progress banner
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
  });
})();
