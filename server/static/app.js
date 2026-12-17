const state = {
  reviews: [],
  settings: {},
  activeStatus: "all",
  searchQuery: "",
  extensionConnected: false,
};

const els = {
  reviewsList: document.getElementById("reviews-list"),
  searchInput: document.getElementById("search-input"),
  globalMode: document.getElementById("global-mode-select"),
  extBadge: document.getElementById("extension-badge"),
  statTotal: document.getElementById("stat-total"),
  statPending: document.getElementById("stat-pending"),
  statPosted: document.getElementById("stat-posted"),
  statOther: document.getElementById("stat-other"),
  reviewModal: document.getElementById("review-modal"),
  reviewForm: document.getElementById("review-form"),
  settingsModal: document.getElementById("settings-modal"),
  settingsForm: document.getElementById("settings-form"),
  toast: document.getElementById("toast"),
};

function showToast(msg) {
  els.toast.textContent = msg;
  els.toast.classList.remove("hidden");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => els.toast.classList.add("hidden"), 3400);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function escapeHtml(value) {
  const div = document.createElement("div");
  div.textContent = value || "";
  return div.innerHTML;
}

function renderStars(rating) {
  const count = Math.max(1, Math.min(5, Number(rating) || 0));
  return "★".repeat(count) + "☆".repeat(5 - count);
}

function copyToClipboardSyncFallback(text) {
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-9999px";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, ta.value.length);
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function copyToClipboard(text) {
  // Always run synchronous copy first so user-gesture context stays intact on iOS Chrome/Safari.
  const syncOk = copyToClipboardSyncFallback(text);
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text).catch(() => {});
    return true;
  }
  return syncOk;
}

function buildReviewTextWithFooter(review) {
  let text = review.review_text || "";
  if (state.settings.append_yelp_attribution && state.settings.attribution_text) {
    text = `${text}\n\n${state.settings.attribution_text}`;
  }
  return text;
}

function buildYelpUrl(review) {
  if (review.yelp_url) return review.yelp_url;
  const params = new URLSearchParams({ find_desc: review.place_name || "" });
  if (review.place_address) params.set("find_loc", review.place_address);
  return `https://www.yelp.com/search?${params.toString()}`;
}

function buildGoogleMapsUrl(review) {
  return (
    review.google_write_review_url ||
    review.google_maps_url ||
    `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
      `${review.place_name} ${review.place_address || ""}`.trim()
    )}`
  );
}

function updateStats(stats) {
  els.statTotal.textContent = stats.total || 0;
  els.statPending.textContent = stats.pending || 0;
  els.statPosted.textContent = stats.posted || 0;
  els.statOther.textContent = (stats.skipped || 0) + (stats.failed || 0);
}

function renderReviews() {
  if (!state.reviews.length) {
    els.reviewsList.innerHTML = `
      <div class="empty-state">
        <p><strong>No reviews here yet.</strong></p>
        <p>Visit a restaurant or landmark on Yelp with the Chrome extension to capture a review, or click <em>+ Draft Review</em> above.</p>
      </div>
    `;
    return;
  }

  els.reviewsList.innerHTML = state.reviews
    .map((r) => {
      const mapsLink = r.google_write_review_url || r.google_maps_url;
      const confBadge =
        r.match_confidence > 0
          ? `<span class="badge badge-category">Match ${(r.match_confidence * 100).toFixed(0)}%</span>`
          : "";
      const categoryBadge = r.category
        ? `<span class="badge badge-category">${escapeHtml(r.category)}</span>`
        : "";
      const yelpLink = r.yelp_url
        ? `<a href="${escapeHtml(r.yelp_url)}" target="_blank" rel="noopener">View on Yelp ↗</a>`
        : "";
      const googleLink = mapsLink
        ? `<a href="${escapeHtml(mapsLink)}" target="_blank" rel="noopener">Google Maps Link ↗</a>`
        : "";
      const errorLine = r.last_error
        ? `<div class="review-meta" style="color:#fca5a5;">Last note: ${escapeHtml(r.last_error)}</div>`
        : "";

      return `
        <article class="review-card" data-id="${escapeHtml(r.id)}">
          <div class="review-top">
            <div>
              <h3 class="place-title">
                ${escapeHtml(r.place_name)}
                ${categoryBadge}
                ${confBadge}
              </h3>
              <p class="place-address">${escapeHtml(r.place_address || "Address not specified")}</p>
            </div>
            <div class="badges">
              <span class="badge badge-${escapeHtml(r.status)}">${escapeHtml(r.status.replace("_", " "))}</span>
            </div>
          </div>

          <div class="stars" aria-label="${r.rating} out of 5 stars">${renderStars(r.rating)}</div>
          <p class="review-body">${escapeHtml(r.review_text)}</p>
          ${errorLine}

          <div class="review-meta">
            <span>Updated ${escapeHtml((r.updated_at || "").slice(0, 10))}</span>
            ${r.yelp_date ? `<span>Yelp date: ${escapeHtml(r.yelp_date)}</span>` : ""}
            ${yelpLink}
            ${googleLink}
          </div>

          <div class="review-actions">
            ${
              state.extensionConnected
                ? `<button class="btn btn-primary" data-action="crosspost" data-mode="prefill">Cross-Post (Pre-fill)</button>
                   <button class="btn" data-action="crosspost" data-mode="auto">Cross-Post (Auto-Submit)</button>`
                : `<button class="btn btn-primary" data-action="crosspost" data-mode="prefill">Copy &amp; Open Google Maps</button>`
            }
            <button class="btn" data-action="open-yelp">Copy &amp; Open Yelp</button>
            <button class="btn btn-ghost" data-action="copy-text">Copy Text</button>
            <button class="btn btn-ghost" data-action="resolve">Find Google Match</button>
            ${r.status !== "posted" ? `<button class="btn btn-success" data-action="mark-posted">Mark Posted</button>` : ""}
            <button class="btn btn-ghost" data-action="edit">Edit</button>
            ${r.status === "pending" ? `<button class="btn btn-ghost" data-action="skip">Skip</button>` : ""}
            <button class="btn btn-ghost btn-danger" data-action="delete">Delete</button>
          </div>
        </article>
      `;
    })
    .join("");
}

async function loadReviews() {
  const params = new URLSearchParams({
    status: state.activeStatus,
    q: state.searchQuery,
  });
  const data = await api(`/api/reviews?${params.toString()}`);
  state.reviews = data.reviews;
  updateStats(data.stats);
  renderReviews();
}

async function loadSettings() {
  const data = await api("/api/settings");
  state.settings = data.settings;
  els.globalMode.value = state.settings.submission_mode || "prefill";
}

function openReviewModal(review = null) {
  document.getElementById("review-modal-title").textContent = review
    ? "Edit Review"
    : "Draft Review";
  document.getElementById("form-review-id").value = review ? review.id : "";
  document.getElementById("form-place-name").value = review ? review.place_name : "";
  document.getElementById("form-place-address").value = review ? review.place_address : "";
  document.getElementById("form-category").value = review ? review.category : "";
  document.getElementById("form-rating").value = review ? String(review.rating) : "5";
  document.getElementById("form-yelp-url").value = review ? review.yelp_url : "";
  document.getElementById("form-review-text").value = review ? review.review_text : "";
  els.reviewModal.showModal();
}

function openSettingsModal() {
  document.getElementById("setting-mode").value =
    state.settings.submission_mode || "prefill";
  document.getElementById("setting-threshold").value =
    state.settings.auto_submit_threshold ?? 0.85;
  document.getElementById("setting-api-key").value =
    state.settings.google_places_api_key || "";
  document.getElementById("setting-attribution").checked = Boolean(
    state.settings.append_yelp_attribution
  );
  document.getElementById("setting-attribution-text").value =
    state.settings.attribution_text || "";
  els.settingsModal.showModal();
}

function dispatchToExtension(type, payload) {
  window.postMessage({ source: "goog-yelp-hub", type, payload }, "*");
}

async function triggerCrossPost(review, modeOverride) {
  const mode = modeOverride || state.settings.submission_mode || "prefill";
  const textToPost = buildReviewTextWithFooter(review);

  if (state.extensionConnected) {
    await api(`/api/reviews/${review.id}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "in_progress", last_error: "" }),
    });
    dispatchToExtension("START_CROSSPOST", {
      review: { ...review, review_text: textToPost },
      mode,
      threshold: state.settings.auto_submit_threshold ?? 0.85,
    });
    showToast(`Sent "${review.place_name}" to Chrome Extension (${mode} mode).`);
  } else {
    // Run copy + window.open synchronously inside the tap gesture so iOS Chrome never blocks them.
    const copied = copyToClipboard(textToPost);
    const targetUrl = buildGoogleMapsUrl(review);
    window.open(targetUrl, "_blank", "noopener");
    await api(`/api/reviews/${review.id}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "in_progress", last_error: "" }),
    });
    showToast(
      copied
        ? "Copied review text! Opening Google Maps — tap stars & paste."
        : "Opening Google Maps (use Copy Text if clipboard prompt blocked)."
    );
  }
  await loadReviews();
}

// Listen for Chrome Extension bridge messages
window.addEventListener("message", (event) => {
  if (event.source !== window || !event.data) return;
  if (event.data.source !== "goog-yelp-extension") return;

  if (event.data.type === "EXTENSION_PONG" || event.data.type === "EXTENSION_READY") {
    const wasConnected = state.extensionConnected;
    state.extensionConnected = true;
    els.extBadge.textContent = "Extension: Connected";
    els.extBadge.className = "ext-badge ext-connected";
    if (!wasConnected) renderReviews();
  } else if (event.data.type === "REVIEW_UPDATED") {
    loadReviews();
  }
});

// Event bindings
document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    tab.classList.add("active");
    state.activeStatus = tab.dataset.status;
    loadReviews();
  });
});

let searchDebounce = null;
els.searchInput.addEventListener("input", (e) => {
  clearTimeout(searchDebounce);
  searchDebounce = setTimeout(() => {
    state.searchQuery = e.target.value;
    loadReviews();
  }, 200);
});

els.globalMode.addEventListener("change", async (e) => {
  const data = await api("/api/settings", {
    method: "PATCH",
    body: JSON.stringify({ submission_mode: e.target.value }),
  });
  state.settings = data.settings;
  dispatchToExtension("SETTINGS_UPDATED", state.settings);
  showToast(`Default mode set to ${e.target.value}.`);
});

document.getElementById("btn-new-review").addEventListener("click", () => openReviewModal());
document.getElementById("btn-mobile-guide").addEventListener("click", () => {
  document.getElementById("mobile-modal").showModal();
});
document.getElementById("btn-settings").addEventListener("click", () => openSettingsModal());
document.getElementById("btn-export").addEventListener("click", async () => {
  const data = await api("/api/export");
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `goog-yelp-reviews-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
});

document.querySelectorAll("[data-close]").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.getElementById(btn.dataset.close).close();
  });
});

els.reviewForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const id = document.getElementById("form-review-id").value;
  const payload = {
    place_name: document.getElementById("form-place-name").value.trim(),
    place_address: document.getElementById("form-place-address").value.trim(),
    category: document.getElementById("form-category").value.trim(),
    rating: Number(document.getElementById("form-rating").value),
    yelp_url: document.getElementById("form-yelp-url").value.trim(),
    review_text: document.getElementById("form-review-text").value.trim(),
  };

  if (id) {
    await api(`/api/reviews/${id}`, { method: "PATCH", body: JSON.stringify(payload) });
    showToast("Review updated.");
  } else {
    await api("/api/reviews", { method: "POST", body: JSON.stringify(payload) });
    showToast("Review added to queue.");
  }
  els.reviewModal.close();
  await loadReviews();
});

els.settingsForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const payload = {
    submission_mode: document.getElementById("setting-mode").value,
    auto_submit_threshold: Number(document.getElementById("setting-threshold").value),
    google_places_api_key: document.getElementById("setting-api-key").value.trim(),
    append_yelp_attribution: document.getElementById("setting-attribution").checked,
    attribution_text: document.getElementById("setting-attribution-text").value.trim(),
  };
  const data = await api("/api/settings", { method: "PATCH", body: JSON.stringify(payload) });
  state.settings = data.settings;
  els.globalMode.value = state.settings.submission_mode;
  dispatchToExtension("SETTINGS_UPDATED", state.settings);
  els.settingsModal.close();
  showToast("Settings saved.");
});

els.reviewsList.addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-action]");
  if (!btn) return;
  const card = btn.closest(".review-card");
  const id = card?.dataset.id;
  const review = state.reviews.find((r) => r.id === id);
  if (!review) return;

  const action = btn.dataset.action;
  try {
    if (action === "crosspost") {
      await triggerCrossPost(review, btn.dataset.mode);
    } else if (action === "open-yelp") {
      const copied = copyToClipboard(buildReviewTextWithFooter(review));
      window.open(buildYelpUrl(review), "_blank", "noopener");
      showToast(copied ? "Copied review text! Opening Yelp…" : "Opening Yelp…");
    } else if (action === "copy-text") {
      const copied = copyToClipboard(buildReviewTextWithFooter(review));
      showToast(copied ? "Review text copied!" : "Unable to copy automatically — use Edit to select.");
    } else if (action === "resolve") {
      const res = await api(`/api/reviews/${id}/resolve`, { method: "POST", body: "{}" });
      if (res.lookup?.matched) {
        showToast(
          `Matched "${res.lookup.matched_name}" (${(res.lookup.confidence * 100).toFixed(0)}%)`
        );
      } else if (res.lookup?.reason === "no_api_key") {
        showToast("Generated Google Maps search link (add Places API key in Settings for exact match).");
      } else {
        showToast(`Places lookup: ${res.lookup?.reason || "no match"}`);
      }
      await loadReviews();
    } else if (action === "mark-posted") {
      await api(`/api/reviews/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ status: "posted", last_error: "" }),
      });
      showToast("Marked as posted.");
      await loadReviews();
    } else if (action === "edit") {
      openReviewModal(review);
    } else if (action === "skip") {
      await api(`/api/reviews/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ status: "skipped" }),
      });
      showToast("Review skipped.");
      await loadReviews();
    } else if (action === "delete") {
      await api(`/api/reviews/${id}`, { method: "DELETE" });
      showToast("Review deleted.");
      await loadReviews();
    }
  } catch (err) {
    showToast(err.message);
  }
});

async function init() {
  await Promise.all([loadSettings(), loadReviews()]);
  dispatchToExtension("EXTENSION_PING", {});
  setTimeout(() => {
    if (!state.extensionConnected) {
      els.extBadge.textContent = "Extension: Not detected";
    }
  }, 900);
}

init();
