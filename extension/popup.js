const HUB_URL = "http://127.0.0.1:8765";

const els = {
  hubStatus: document.getElementById("hub-status"),
  modeSelect: document.getElementById("mode-select"),
  placeName: document.getElementById("place-name"),
  placeAddress: document.getElementById("place-address"),
  rating: document.getElementById("rating"),
  reviewText: document.getElementById("review-text"),
  queueList: document.getElementById("queue-list"),
  queueCount: document.getElementById("queue-count"),
  btnProfileAll: document.getElementById("btn-capture-profile"),
};

let currentYelpMeta = { yelp_url: "", yelp_date: "", category: "" };

function buildReviewFromForm() {
  return {
    place_name: els.placeName.value.trim(),
    place_address: els.placeAddress.value.trim(),
    rating: Number(els.rating.value) || 5,
    review_text: els.reviewText.value.trim(),
    yelp_url: currentYelpMeta.yelp_url || "",
    yelp_date: currentYelpMeta.yelp_date || "",
    category: currentYelpMeta.category || "",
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
    sub.textContent = `${"★".repeat(r.rating || 5)} · ${r.status}`;
    info.appendChild(name);
    info.appendChild(sub);

    const goBtn = document.createElement("button");
    goBtn.className = "btn btn-primary";
    goBtn.textContent = r.status === "posted" ? "Re-open" : "Post";
    goBtn.addEventListener("click", () => {
      chrome.runtime.sendMessage({
        type: "START_CROSSPOST",
        review: r,
        mode: els.modeSelect.value,
      });
    });

    li.appendChild(info);
    li.appendChild(goBtn);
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

async function detectActiveYelpTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url?.includes("yelp.com")) return;

  chrome.tabs.sendMessage(tab.id, { type: "EXTRACT_YELP_CONTEXT" }, (ctx) => {
    if (chrome.runtime.lastError || !ctx) return;
    if (ctx.pageType === "profile" && ctx.reviews?.length) {
      els.btnProfileAll.classList.remove("hidden");
      els.btnProfileAll.dataset.tabId = String(tab.id);
    }
    if (ctx.review) {
      els.placeName.value = ctx.review.place_name || "";
      els.placeAddress.value = ctx.review.place_address || "";
      els.rating.value = String(ctx.review.rating || 5);
      els.reviewText.value = ctx.review.review_text || "";
      currentYelpMeta = {
        yelp_url: ctx.review.yelp_url || "",
        yelp_date: ctx.review.yelp_date || "",
        category: ctx.review.category || "",
      };
    }
  });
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

document.getElementById("btn-crosspost-now").addEventListener("click", () => {
  const review = buildReviewFromForm();
  if (!review.place_name || !review.review_text) return;
  chrome.runtime.sendMessage({
    type: "START_CROSSPOST",
    review,
    mode: els.modeSelect.value,
  });
});

els.btnProfileAll.addEventListener("click", () => {
  const tabId = Number(els.btnProfileAll.dataset.tabId);
  if (!tabId) return;
  chrome.tabs.sendMessage(tabId, { type: "EXTRACT_ALL_PROFILE_REVIEWS" }, (res) => {
    if (!res?.reviews?.length) return;
    chrome.runtime.sendMessage(
      { type: "CAPTURE_BULK", reviews: res.reviews },
      () => refreshState()
    );
  });
});

refreshState();
detectActiveYelpTab();
