const state = {
  reviews: [],
  settings: {},
  lanUrl: "",
  activeFilter: "all",
  searchQuery: "",
  extensionConnected: false,
  modalPhotos: [],
};

const els = {
  reviewsList: document.getElementById("reviews-list"),
  searchInput: document.getElementById("search-input"),
  globalMode: document.getElementById("global-mode-select"),
  extBadge: document.getElementById("extension-badge"),
  statTotal: document.getElementById("stat-total"),
  statNeedsGoogle: document.getElementById("stat-needs-google"),
  statNeedsYelp: document.getElementById("stat-needs-yelp"),
  statSyncedBoth: document.getElementById("stat-synced-both"),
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

function formatPlatformStatus(status) {
  const labels = {
    pending: "Pending",
    posted: "Posted",
    needs_update: "Update needed",
    in_progress: "In progress",
    skipped: "Skipped",
    failed: "Failed",
    none: "Not set",
  };
  return labels[status] || status || "Pending";
}

function platformActionLabel(platformName, platformStatus) {
  if (platformStatus === "needs_update") return `Update on ${platformName}`;
  if (platformStatus === "posted") return `Re-open ${platformName}`;
  return `Add to ${platformName}`;
}

function updateStats(stats) {
  els.statTotal.textContent = stats.total || 0;
  els.statNeedsGoogle.textContent = stats.needs_google || 0;
  els.statNeedsYelp.textContent = stats.needs_yelp || 0;
  els.statSyncedBoth.textContent = stats.synced_both || 0;
}

function renderReviews() {
  if (!state.reviews.length) {
    els.reviewsList.innerHTML = `
      <div class="empty-state">
        <p><strong>No matching reviews here yet.</strong></p>
        <p>Capture reviews from Yelp or Google Maps with the Chrome extension, or click <em>+ Draft Review</em> above.</p>
      </div>
    `;
    return;
  }

  els.reviewsList.innerHTML = state.reviews
    .map((r) => {
      const yStatus = r.yelp_status || "pending";
      const gStatus = r.google_status || "pending";
      const mapsLink = r.google_write_review_url || r.google_maps_url;
      const confBadge =
        r.match_confidence > 0
          ? `<span class="badge badge-category">Match ${(r.match_confidence * 100).toFixed(0)}%</span>`
          : "";
      const categoryBadge = r.category
        ? `<span class="badge badge-category">${escapeHtml(r.category)}</span>`
        : "";
      const yelpLink = r.yelp_url
        ? `<a href="${escapeHtml(r.yelp_url)}" target="_blank" rel="noopener">Yelp ↗</a>`
        : "";
      const googleLink = mapsLink
        ? `<a href="${escapeHtml(mapsLink)}" target="_blank" rel="noopener">Google Maps ↗</a>`
        : "";
      const errorLine = r.last_error
        ? `<div class="review-meta" style="color:#fca5a5;">Last note: ${escapeHtml(r.last_error)}</div>`
        : "";
      const photosRow =
        Array.isArray(r.photos) && r.photos.length
          ? `<div class="review-photos">${r.photos
              .map(
                (url) =>
                  `<img class="review-photo-thumb" src="${escapeHtml(url)}" alt="Review photo" loading="lazy" data-action="view-photo" data-url="${escapeHtml(url)}" />`
              )
              .join("")}</div>`
          : "";

      const googleBtnLabel = platformActionLabel("Google Maps", gStatus);
      const yelpBtnLabel = platformActionLabel("Yelp", yStatus);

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
              <span class="badge badge-${escapeHtml(yStatus)}">Yelp: ${escapeHtml(formatPlatformStatus(yStatus))}</span>
              <span class="badge badge-${escapeHtml(gStatus)}">Maps: ${escapeHtml(formatPlatformStatus(gStatus))}</span>
            </div>
          </div>

          <div class="stars" aria-label="${r.rating} out of 5 stars">${renderStars(r.rating)}</div>
          <p class="review-body">${escapeHtml(r.review_text)}</p>
          ${photosRow}
          ${errorLine}

          <div class="review-meta">
            <span>Updated ${escapeHtml((r.updated_at || "").slice(0, 10))}</span>
            ${r.yelp_date ? `<span>Yelp date: ${escapeHtml(r.yelp_date)}</span>` : ""}
            ${r.google_date ? `<span>Maps date: ${escapeHtml(r.google_date)}</span>` : ""}
            ${yelpLink}
            ${googleLink}
          </div>

          <div class="review-actions">
            ${
              state.extensionConnected
                ? `<button class="btn btn-primary" data-action="crosspost" data-target="google" data-mode="prefill">${escapeHtml(googleBtnLabel)} (Pre-fill)</button>
                   <button class="btn" data-action="crosspost" data-target="google" data-mode="auto">${escapeHtml(googleBtnLabel)} (Auto)</button>
                   <button class="btn btn-yelp" data-action="crosspost" data-target="yelp" data-mode="prefill">${escapeHtml(yelpBtnLabel)} (Pre-fill)</button>
                   <button class="btn" data-action="crosspost" data-target="yelp" data-mode="auto">${escapeHtml(yelpBtnLabel)} (Auto)</button>`
                : `<button class="btn btn-primary" data-action="crosspost" data-target="google" data-mode="prefill">Copy &amp; ${escapeHtml(googleBtnLabel)}</button>
                   <button class="btn btn-yelp" data-action="crosspost" data-target="yelp" data-mode="prefill">Copy &amp; ${escapeHtml(yelpBtnLabel)}</button>`
            }
            <button class="btn btn-ghost" data-action="copy-text">Copy Text</button>
            <button class="btn btn-ghost" data-action="resolve">Find Google Match</button>
            ${yStatus !== "posted" ? `<button class="btn btn-success" data-action="mark-yelp-posted">Mark Yelp Posted</button>` : ""}
            ${gStatus !== "posted" ? `<button class="btn btn-success" data-action="mark-google-posted">Mark Maps Posted</button>` : ""}
            <button class="btn btn-ghost" data-action="edit">Edit / Update</button>
            ${r.status !== "skipped" ? `<button class="btn btn-ghost" data-action="skip">Skip</button>` : ""}
            <button class="btn btn-ghost btn-danger" data-action="delete">Delete</button>
          </div>
        </article>
      `;
    })
    .join("");
}

async function loadReviews() {
  const params = new URLSearchParams({ q: state.searchQuery });
  if (["needs_google", "needs_yelp", "synced_both"].includes(state.activeFilter)) {
    params.set("platform", state.activeFilter);
  } else {
    params.set("status", state.activeFilter);
  }
  const data = await api(`/api/reviews?${params.toString()}`);
  state.reviews = data.reviews;
  updateStats(data.stats);
  renderReviews();
}

async function loadSettings() {
  const [settingsData, healthData] = await Promise.all([
    api("/api/settings"),
    api("/api/health").catch(() => null),
  ]);
  state.settings = settingsData.settings;
  els.globalMode.value = state.settings.submission_mode || "prefill";
  if (healthData?.lan_url) {
    state.lanUrl = healthData.lan_url;
  }
}

function updateQrModal(urlOverride) {
  const urlInput = document.getElementById("qr-url-input");
  const qrImg = document.getElementById("qr-image");
  const qrDownload = document.getElementById("btn-qr-download");
  const targetUrl =
    (urlOverride ?? urlInput.value.trim()) ||
    state.lanUrl ||
    window.location.origin;
  urlInput.value = targetUrl;
  const encoded = encodeURIComponent(targetUrl);
  qrImg.src = `/api/qr.svg?url=${encoded}`;
  qrDownload.href = `/api/qr.png?url=${encoded}`;
}

function renderModalPhotos() {
  const grid = document.getElementById("form-photos-preview");
  if (!state.modalPhotos.length) {
    grid.innerHTML = "";
    return;
  }
  grid.innerHTML = state.modalPhotos
    .map(
      (url, idx) => `
      <div class="photo-thumb-wrap">
        <img src="${escapeHtml(url)}" alt="Uploaded photo ${idx + 1}" />
        <button type="button" class="photo-remove-btn" data-remove-photo="${idx}" title="Remove photo">✕</button>
      </div>
    `
    )
    .join("");
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error(`Failed to read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

async function uploadPhotoFiles(fileList) {
  const files = Array.from(fileList || []).filter((f) => f && f.type.startsWith("image/"));
  if (!files.length) return;
  const statusEl = document.getElementById("photo-upload-status");
  statusEl.textContent = `Uploading ${files.length} photo${files.length > 1 ? "s" : ""}…`;
  statusEl.classList.remove("hidden");
  try {
    for (const file of files) {
      const dataUrl = await readFileAsDataUrl(file);
      const res = await api("/api/photos", {
        method: "POST",
        body: JSON.stringify({ filename: file.name, data_url: dataUrl }),
      });
      if (res.photo?.url) {
        state.modalPhotos.push(res.photo.url);
        renderModalPhotos();
      }
    }
    showToast(`Uploaded ${files.length} photo${files.length > 1 ? "s" : ""}.`);
  } catch (err) {
    showToast(err.message);
  } finally {
    statusEl.classList.add("hidden");
  }
}

function openReviewModal(review = null) {
  document.getElementById("review-modal-title").textContent = review
    ? "Edit / Update Review (syncs updates to both platforms)"
    : "Draft Review";
  document.getElementById("form-review-id").value = review ? review.id : "";
  document.getElementById("form-place-name").value = review ? review.place_name : "";
  document.getElementById("form-place-address").value = review ? review.place_address : "";
  document.getElementById("form-category").value = review ? review.category : "";
  document.getElementById("form-rating").value = review ? String(review.rating) : "5";
  document.getElementById("form-source-platform").value = review
    ? review.source_platform || "hub"
    : "hub";
  document.getElementById("form-yelp-url").value = review ? review.yelp_url : "";
  document.getElementById("form-google-url").value = review
    ? review.google_maps_url || ""
    : "";
  document.getElementById("form-review-text").value = review ? review.review_text : "";
  state.modalPhotos = Array.isArray(review?.photos) ? [...review.photos] : [];
  document.getElementById("form-photo-input").value = "";
  renderModalPhotos();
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

async function triggerCrossPost(review, targetPlatform, modeOverride) {
  const target = targetPlatform || "google";
  const mode = modeOverride || state.settings.submission_mode || "prefill";
  const textToPost = buildReviewTextWithFooter(review);
  const statusField = target === "yelp" ? "yelp_status" : "google_status";

  if (state.extensionConnected) {
    await api(`/api/reviews/${review.id}`, {
      method: "PATCH",
      body: JSON.stringify({ [statusField]: "in_progress", last_error: "" }),
    });
    dispatchToExtension("START_CROSSPOST", {
      review: { ...review, review_text: textToPost },
      target,
      mode,
      threshold: state.settings.auto_submit_threshold ?? 0.85,
    });
    const destLabel = target === "yelp" ? "Yelp" : "Google Maps";
    showToast(`Sent "${review.place_name}" to Chrome Extension for ${destLabel} (${mode} mode).`);
  } else {
    const copied = copyToClipboard(textToPost);
    const targetUrl =
      target === "yelp" ? buildYelpUrl(review) : buildGoogleMapsUrl(review);
    window.open(targetUrl, "_blank", "noopener");
    await api(`/api/reviews/${review.id}`, {
      method: "PATCH",
      body: JSON.stringify({ [statusField]: "in_progress", last_error: "" }),
    });
    const destLabel = target === "yelp" ? "Yelp" : "Google Maps";
    showToast(
      copied
        ? `Copied review text! Opening ${destLabel} — tap stars & paste.`
        : `Opening ${destLabel} (use Copy Text if clipboard prompt blocked).`
    );
  }
  await loadReviews();
}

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

document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    tab.classList.add("active");
    state.activeFilter = tab.dataset.filter;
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
document.getElementById("btn-add-photos").addEventListener("click", () => {
  document.getElementById("form-photo-input").click();
});
document.getElementById("form-photo-input").addEventListener("change", (e) => {
  uploadPhotoFiles(e.target.files);
  e.target.value = "";
});
document.getElementById("form-photos-preview").addEventListener("click", (e) => {
  const removeBtn = e.target.closest("button[data-remove-photo]");
  if (!removeBtn) return;
  const idx = Number(removeBtn.dataset.removePhoto);
  if (Number.isInteger(idx) && idx >= 0 && idx < state.modalPhotos.length) {
    state.modalPhotos.splice(idx, 1);
    renderModalPhotos();
  }
});
document.getElementById("btn-mobile-guide").addEventListener("click", () => {
  updateQrModal(state.lanUrl || window.location.origin);
  document.getElementById("mobile-modal").showModal();
});
document.getElementById("btn-qr-refresh").addEventListener("click", () => {
  updateQrModal();
  showToast("QR code updated.");
});
document.getElementById("btn-qr-copy").addEventListener("click", () => {
  const val = document.getElementById("qr-url-input").value.trim();
  const ok = copyToClipboard(val);
  showToast(ok ? `Copied ${val}` : "Select the URL input to copy.");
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
  const sourcePlatform = document.getElementById("form-source-platform").value;
  const payload = {
    place_name: document.getElementById("form-place-name").value.trim(),
    place_address: document.getElementById("form-place-address").value.trim(),
    category: document.getElementById("form-category").value.trim(),
    rating: Number(document.getElementById("form-rating").value),
    source_platform: sourcePlatform,
    yelp_url: document.getElementById("form-yelp-url").value.trim(),
    google_maps_url: document.getElementById("form-google-url").value.trim(),
    review_text: document.getElementById("form-review-text").value.trim(),
    photos: state.modalPhotos,
  };

  if (id) {
    await api(`/api/reviews/${id}`, { method: "PATCH", body: JSON.stringify(payload) });
    showToast("Review updated (any already-posted platform flagged for update).");
  } else {
    if (sourcePlatform === "yelp") payload.yelp_posted = true;
    if (sourcePlatform === "google") payload.google_posted = true;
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
  const photoThumb = e.target.closest('[data-action="view-photo"]');
  if (photoThumb) {
    const url = photoThumb.dataset.url;
    if (url) {
      document.getElementById("photo-lightbox-img").src = url;
      document.getElementById("btn-photo-download").href = url;
      document.getElementById("photo-modal").showModal();
    }
    return;
  }
  const btn = e.target.closest("button[data-action]");
  if (!btn) return;
  const card = btn.closest(".review-card");
  const id = card?.dataset.id;
  const review = state.reviews.find((r) => r.id === id);
  if (!review) return;

  const action = btn.dataset.action;
  try {
    if (action === "crosspost") {
      await triggerCrossPost(review, btn.dataset.target, btn.dataset.mode);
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
    } else if (action === "mark-yelp-posted") {
      await api(`/api/reviews/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ yelp_status: "posted", last_error: "" }),
      });
      showToast("Marked Yelp as posted.");
      await loadReviews();
    } else if (action === "mark-google-posted") {
      await api(`/api/reviews/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ google_status: "posted", last_error: "" }),
      });
      showToast("Marked Google Maps as posted.");
      await loadReviews();
    } else if (action === "edit") {
      openReviewModal(review);
    } else if (action === "skip") {
      await api(`/api/reviews/${id}`, {
        method: "PATCH",
        body: JSON.stringify({
          yelp_status: "skipped",
          google_status: "skipped",
          status: "skipped",
        }),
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
