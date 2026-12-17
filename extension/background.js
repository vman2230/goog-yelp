importScripts("shared.js");

const HUB_BASE = "http://127.0.0.1:8765";

const DEFAULT_SETTINGS = {
  submission_mode: "prefill", // "prefill" | "auto"
  auto_submit_threshold: 0.85,
  sync_with_hub: true,
  append_yelp_attribution: false,
  attribution_text: "",
};

async function getStore() {
  const data = await chrome.storage.local.get({
    reviews: [],
    settings: DEFAULT_SETTINGS,
    tabTasks: {},
  });
  return {
    reviews: Array.isArray(data.reviews) ? data.reviews : [],
    settings: { ...DEFAULT_SETTINGS, ...(data.settings || {}) },
    tabTasks: data.tabTasks || {},
  };
}

async function saveReviews(reviews) {
  await chrome.storage.local.set({ reviews });
}

async function upsertLocalReview(payload) {
  const store = await getStore();
  const dedupeKey = GoogYelpShared.computeDedupeKey(payload);
  const now = new Date().toISOString();
  const idx = store.reviews.findIndex(
    (r) => (payload.id && r.id === payload.id) || r.dedupe_key === dedupeKey
  );

  let record;
  if (idx >= 0) {
    record = {
      ...store.reviews[idx],
      ...payload,
      dedupe_key: dedupeKey,
      updated_at: now,
    };
    store.reviews[idx] = record;
  } else {
    record = {
      id: payload.id || crypto.randomUUID(),
      dedupe_key: dedupeKey,
      place_name: payload.place_name || "",
      place_address: payload.place_address || "",
      category: payload.category || "",
      rating: Number(payload.rating) || 5,
      review_text: payload.review_text || "",
      yelp_url: payload.yelp_url || "",
      yelp_review_id: payload.yelp_review_id || "",
      yelp_date: payload.yelp_date || "",
      google_maps_url:
        payload.google_maps_url ||
        GoogYelpShared.buildGoogleMapsSearchUrl(
          payload.place_name,
          payload.place_address
        ),
      google_write_review_url: payload.google_write_review_url || "",
      match_confidence: Number(payload.match_confidence || 0),
      status: payload.status || "pending",
      last_error: payload.last_error || "",
      created_at: now,
      updated_at: now,
    };
    store.reviews.unshift(record);
  }
  await saveReviews(store.reviews);
  return record;
}

async function hubFetch(path, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const res = await fetch(`${HUB_BASE}${path}`, {
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      ...options,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function syncReviewToHub(review) {
  const store = await getStore();
  if (!store.settings.sync_with_hub) return { synced: false, review };

  const res = await hubFetch("/api/reviews", {
    method: "POST",
    body: JSON.stringify(review),
  });
  if (res && res.review) {
    const merged = await upsertLocalReview(res.review);
    return { synced: true, review: merged };
  }
  return { synced: false, review };
}

async function updateStatusBoth(reviewId, updates) {
  const store = await getStore();
  const idx = store.reviews.findIndex((r) => r.id === reviewId);
  if (idx >= 0) {
    store.reviews[idx] = {
      ...store.reviews[idx],
      ...updates,
      updated_at: new Date().toISOString(),
    };
    await saveReviews(store.reviews);
  }

  if (store.settings.sync_with_hub && reviewId) {
    await hubFetch(`/api/reviews/${encodeURIComponent(reviewId)}`, {
      method: "PATCH",
      body: JSON.stringify(updates),
    });
  }
}

async function launchCrossPost(rawReview, modeOverride, thresholdOverride) {
  const store = await getStore();
  const mode = modeOverride || store.settings.submission_mode || "prefill";
  const threshold = Number(
    thresholdOverride ?? store.settings.auto_submit_threshold ?? 0.85
  );

  let saved = await upsertLocalReview({ ...rawReview, status: "in_progress", last_error: "" });
  const syncRes = await syncReviewToHub(saved);
  saved = syncRes.review;

  // If hub has a Places API key configured, try resolving exact writeAReviewUri first.
  if (syncRes.synced && !saved.google_write_review_url) {
    const resolved = await hubFetch(`/api/reviews/${encodeURIComponent(saved.id)}/resolve`, {
      method: "POST",
      body: "{}",
    });
    if (resolved && resolved.review) {
      saved = await upsertLocalReview(resolved.review);
    }
  }

  let textToPost = saved.review_text || "";
  if (store.settings.append_yelp_attribution && store.settings.attribution_text) {
    textToPost = `${textToPost}\n\n${store.settings.attribution_text}`;
  }

  const targetUrl =
    saved.google_write_review_url ||
    saved.google_maps_url ||
    GoogYelpShared.buildGoogleMapsSearchUrl(saved.place_name, saved.place_address);

  const tab = await chrome.tabs.create({ url: targetUrl, active: true });
  const current = await getStore();
  const tabTasks = { ...current.tabTasks };
  tabTasks[String(tab.id)] = {
    review: { ...saved, review_text: textToPost },
    mode,
    threshold,
    directWriteUrl: Boolean(saved.google_write_review_url),
    createdAt: Date.now(),
    state: "starting",
  };
  await chrome.storage.local.set({ tabTasks });
  return { ok: true, tabId: tab.id, review: saved, synced: syncRes.synced };
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const store = await getStore();
  if (store.tabTasks[String(tabId)]) {
    const next = { ...store.tabTasks };
    delete next[String(tabId)];
    await chrome.storage.local.set({ tabTasks: next });
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    if (!message || !message.type) {
      sendResponse({ ok: false, error: "Missing message type" });
      return;
    }

    if (message.type === "CAPTURE_REVIEW") {
      const saved = await upsertLocalReview(message.review);
      const syncRes = await syncReviewToHub(saved);
      sendResponse({ ok: true, review: syncRes.review, synced: syncRes.synced });
      return;
    }

    if (message.type === "CAPTURE_BULK") {
      const items = Array.isArray(message.reviews) ? message.reviews : [];
      const savedList = [];
      for (const item of items) {
        savedList.push(await upsertLocalReview(item));
      }
      const store = await getStore();
      let synced = false;
      if (store.settings.sync_with_hub && savedList.length) {
        const res = await hubFetch("/api/reviews/bulk", {
          method: "POST",
          body: JSON.stringify({ reviews: savedList }),
        });
        synced = Boolean(res);
      }
      sendResponse({ ok: true, count: savedList.length, synced });
      return;
    }

    if (message.type === "START_CROSSPOST") {
      const result = await launchCrossPost(
        message.review,
        message.mode,
        message.threshold
      );
      sendResponse(result);
      return;
    }

    if (message.type === "GET_TAB_TASK") {
      const tabId = sender.tab?.id;
      if (!tabId) {
        sendResponse({ task: null });
        return;
      }
      const store = await getStore();
      sendResponse({ task: store.tabTasks[String(tabId)] || null });
      return;
    }

    if (message.type === "UPDATE_TASK_STATUS") {
      const tabId = sender.tab?.id;
      const store = await getStore();
      const task = tabId ? store.tabTasks[String(tabId)] : null;
      const reviewId = message.reviewId || task?.review?.id;

      if (reviewId) {
        await updateStatusBoth(reviewId, {
          status: message.status,
          last_error: message.last_error || "",
          match_confidence:
            message.match_confidence ?? task?.review?.match_confidence ?? 0,
        });
      }

      if (tabId && task && (message.status === "posted" || message.clearTask)) {
        const next = { ...store.tabTasks };
        delete next[String(tabId)];
        await chrome.storage.local.set({ tabTasks: next });
      }
      sendResponse({ ok: true });
      return;
    }

    if (message.type === "GET_STATE") {
      const store = await getStore();
      const hubHealth = store.settings.sync_with_hub
        ? await hubFetch("/api/health")
        : null;
      sendResponse({
        reviews: store.reviews,
        settings: store.settings,
        hubOnline: Boolean(hubHealth && hubHealth.ok),
      });
      return;
    }

    if (message.type === "SAVE_SETTINGS") {
      const store = await getStore();
      const merged = { ...store.settings, ...(message.settings || {}) };
      await chrome.storage.local.set({ settings: merged });
      if (merged.sync_with_hub) {
        await hubFetch("/api/settings", {
          method: "PATCH",
          body: JSON.stringify({
            submission_mode: merged.submission_mode,
            auto_submit_threshold: merged.auto_submit_threshold,
            append_yelp_attribution: merged.append_yelp_attribution,
            attribution_text: merged.attribution_text,
          }),
        });
      }
      sendResponse({ ok: true, settings: merged });
      return;
    }

    sendResponse({ ok: false, error: `Unknown message: ${message.type}` });
  })();

  return true;
});
