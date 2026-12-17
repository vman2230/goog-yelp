const HUB_URL = "http://127.0.0.1:8765";

const els = {
  hubStatus: document.getElementById("hub-status"),
  modeSelect: document.getElementById("mode-select"),
  captureTitle: document.getElementById("capture-title"),
  placeName: document.getElementById("place-name"),
  placeAddress: document.getElementById("place-address"),
  rating: document.getElementById("rating"),
  reviewText: document.getElementById("review-text"),
  queueList: document.getElementById("queue-list"),
  queueCount: document.getElementById("queue-count"),
  btnProfileAll: document.getElementById("btn-capture-profile"),
};

let currentMeta = {
  source_platform: "hub",
  yelp_url: "",
  yelp_date: "",
  google_maps_url: "",
  google_date: "",
  category: "",
};
let profileExtractType = "EXTRACT_ALL_PROFILE_REVIEWS";

function buildReviewFromForm() {
  return {
    place_name: els.placeName.value.trim(),
    place_address: els.placeAddress.value.trim(),
    rating: Number(els.rating.value) || 5,
    review_text: els.reviewText.value.trim(),
    source_platform: currentMeta.source_platform || "hub",
    yelp_url: currentMeta.yelp_url || "",
    yelp_date: currentMeta.yelp_date || "",
    google_maps_url: currentMeta.google_maps_url || "",
    google_date: currentMeta.google_date || "",
    category: currentMeta.category || "",
  };
}

function renderQueue(reviews) {
  els.queueCount.textContent = `${reviews.length} total`;
  if (!reviews.length) {
    els.queueList.innerHTML = `<li class="muted">No captured reviews yet.</li>`;
    return;
  }
  els.queueList.innerHTML = "";
  for (const r of reviews.slice(0, 8)) {
    const li = document.createElement("li");
    li.className = "queue-item";

    const info = document.createElement("div");
    const name = document.createElement("div");
    name.className = "queue-name";
    name.textContent = r.place_name;
    const sub = document.createElement("div");
    sub.className = "queue-sub";
    const ySt = r.yelp_status || "pending";
    const gSt = r.google_status || "pending";
    sub.textContent = `${"★".repeat(r.rating || 5)} · Y:${ySt} · G:${gSt}`;
    info.appendChild(name);
    info.appendChild(sub);

    const actions = document.createElement("div");
    actions.style.display = "flex";
    actions.style.gap = "4px";

    const gBtn = document.createElement("button");
    gBtn.className = "btn btn-primary";
    gBtn.textContent = gSt === "needs_update" ? "Upd G" : "→ G";
    gBtn.title = "Add / Update on Google Maps";
    gBtn.addEventListener("click", () => {
      chrome.runtime.sendMessage({
        type: "START_CROSSPOST",
        target: "google",
        review: r,
        mode: els.modeSelect.value,
      });
    });

    const yBtn = document.createElement("button");
    yBtn.className = "btn";
    yBtn.style.background = "#d32323";
    yBtn.style.borderColor = "#d32323";
    yBtn.style.color = "#fff";
    yBtn.textContent = ySt === "needs_update" ? "Upd Y" : "→ Y";
    yBtn.title = "Add / Update on Yelp";
    yBtn.addEventListener("click", () => {
      chrome.runtime.sendMessage({
        type: "START_CROSSPOST",
        target: "yelp",
        review: r,
        mode: els.modeSelect.value,
      });
    });

    actions.appendChild(gBtn);
    actions.appendChild(yBtn);
    li.appendChild(info);
    li.appendChild(actions);
    els.queueList.appendChild(li);
  }
}

async function refreshState() {
  chrome.runtime.sendMessage({ type: "GET_STATE" }, (res) => {
    if (!res) return;
    els.hubStatus.textContent = res.hubOnline
      ? "Local Hub: Connected (127.0.0.1:8765)"
      : "Standalone Mode (Local Hub offline)";
    els.modeSelect.value = res.settings?.submission_mode || "prefill";
    renderQueue(res.reviews || []);
  });
}

function populateFromContext(ctx, label) {
  if (!ctx) return;
  if (label) els.captureTitle.textContent = label;
  if (ctx.review) {
    els.placeName.value = ctx.review.place_name || "";
    els.placeAddress.value = ctx.review.place_address || "";
    els.rating.value = String(ctx.review.rating || 5);
    els.reviewText.value = ctx.review.review_text || "";
    currentMeta = {
      source_platform: ctx.review.source_platform || "hub",
      yelp_url: ctx.review.yelp_url || "",
      yelp_date: ctx.review.yelp_date || "",
      google_maps_url: ctx.review.google_maps_url || "",
      google_date: ctx.review.google_date || "",
      category: ctx.review.category || "",
    };
  }
}

async function detectActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url) return;

  if (tab.url.includes("yelp.com")) {
    chrome.tabs.sendMessage(tab.id, { type: "EXTRACT_YELP_CONTEXT" }, (ctx) => {
      if (chrome.runtime.lastError || !ctx) return;
      if (ctx.pageType === "profile" && ctx.reviews?.length) {
        profileExtractType = "EXTRACT_ALL_PROFILE_REVIEWS";
        els.btnProfileAll.textContent = `Queue All (${ctx.reviews.length})`;
        els.btnProfileAll.classList.remove("hidden");
        els.btnProfileAll.dataset.tabId = String(tab.id);
      }
      populateFromContext(ctx, "Captured from Yelp");
    });
  } else if (tab.url.includes("google.com/maps") || tab.url.includes("maps.google.com")) {
    chrome.tabs.sendMessage(tab.id, { type: "EXTRACT_MAPS_CONTEXT" }, (ctx) => {
      if (chrome.runtime.lastError || !ctx) return;
      if (ctx.pageType === "maps_contrib" && ctx.reviews?.length) {
        profileExtractType = "EXTRACT_ALL_MAPS_REVIEWS";
        els.btnProfileAll.textContent = `Queue All (${ctx.reviews.length})`;
        els.btnProfileAll.classList.remove("hidden");
        els.btnProfileAll.dataset.tabId = String(tab.id);
      }
      populateFromContext(ctx, "Captured from Google Maps");
    });
  }
}

document.getElementById("btn-open-hub").addEventListener("click", () => {
  chrome.tabs.create({ url: HUB_URL });
});

els.modeSelect.addEventListener("change", () => {
  chrome.runtime.sendMessage({
    type: "SAVE_SETTINGS",
    settings: { submission_mode: els.modeSelect.value },
  });
});

document.getElementById("btn-save-only").addEventListener("click", () => {
  const review = buildReviewFromForm();
  if (!review.place_name) return;
  chrome.runtime.sendMessage({ type: "CAPTURE_REVIEW", review }, () => refreshState());
});

document.getElementById("btn-crosspost-google").addEventListener("click", () => {
  const review = buildReviewFromForm();
  if (!review.place_name || !review.review_text) return;
  chrome.runtime.sendMessage({
    type: "START_CROSSPOST",
    target: "google",
    review,
    mode: els.modeSelect.value,
  });
});

document.getElementById("btn-crosspost-yelp").addEventListener("click", () => {
  const review = buildReviewFromForm();
  if (!review.place_name || !review.review_text) return;
  chrome.runtime.sendMessage({
    type: "START_CROSSPOST",
    target: "yelp",
    review,
    mode: els.modeSelect.value,
  });
});

els.btnProfileAll.addEventListener("click", () => {
  const tabId = Number(els.btnProfileAll.dataset.tabId);
  if (!tabId) return;
  chrome.tabs.sendMessage(tabId, { type: profileExtractType }, (res) => {
    if (!res?.reviews?.length) return;
    chrome.runtime.sendMessage(
      { type: "CAPTURE_BULK", reviews: res.reviews },
      () => refreshState()
    );
  });
});

refreshState();
detectActiveTab();
