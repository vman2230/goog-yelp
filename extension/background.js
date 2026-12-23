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

function findLocalReviewIndex(reviews, payload, dedupeKey) {
  const byIdOrKey = reviews.findIndex(
    (r) => (payload.id && r.id === payload.id) || r.dedupe_key === dedupeKey
  );
  if (byIdOrKey >= 0) return byIdOrKey;

  const normName = GoogYelpShared.normalizeText(payload.place_name);
  const normAddr = GoogYelpShared.normalizeText(payload.place_address);
  if (!normName) return -1;
  return reviews.findIndex((r) => {
    if (GoogYelpShared.normalizeText(r.place_name) !== normName) return false;
    const candAddr = GoogYelpShared.normalizeText(r.place_address);
    return !normAddr || !candAddr || normAddr === candAddr;
  });
}

async function upsertLocalReview(payload) {
  const store = await getStore();
  const dedupeKey = GoogYelpShared.computeDedupeKey(payload);
  const now = new Date().toISOString();
  const idx = findLocalReviewIndex(store.reviews, payload, dedupeKey);
  const source = payload.source_platform || "yelp";
  const sig = GoogYelpShared.computeContentSignature(payload.rating, payload.review_text);

  let record;
  if (idx >= 0) {
    const prev = store.reviews[idx];
    let yelpStatus = payload.yelp_status || prev.yelp_status || "pending";
    let googleStatus = payload.google_status || prev.google_status || "pending";
    let yelpSig = prev.yelp_synced_sig || "";
    let googleSig = prev.google_synced_sig || "";

    if (source === "yelp" && payload.yelp_posted !== false) {
      yelpStatus = payload.yelp_status || "posted";
      yelpSig = sig;
      if (googleStatus === "posted" && googleSig && googleSig !== sig) {
        googleStatus = "needs_update";
      }
    } else if (source === "google" && payload.google_posted !== false) {
      googleStatus = payload.google_status || "posted";
      googleSig = sig;
      if (yelpStatus === "posted" && yelpSig && yelpSig !== sig) {
        yelpStatus = "needs_update";
      }
    }

    record = {
      ...prev,
      ...payload,
      dedupe_key: prev.dedupe_key || dedupeKey,
      yelp_status: yelpStatus,
      google_status: googleStatus,
      yelp_synced_sig: yelpSig,
      google_synced_sig: googleSig,
      updated_at: now,
    };
    store.reviews[idx] = record;
  } else {
    const yelpStatus =
      payload.yelp_status ||
      (source === "yelp" && payload.yelp_posted ? "posted" : "pending");
    const googleStatus =
      payload.google_status ||
      (source === "google" && payload.google_posted !== false ? "posted" : "pending");

    record = {
      id: payload.id || crypto.randomUUID(),
      dedupe_key: dedupeKey,
      place_name: payload.place_name || "",
      place_address: payload.place_address || "",
      category: payload.category || "",
      rating: Number(payload.rating) || 5,
      review_text: payload.review_text || "",
      source_platform: source,
      yelp_url:
        payload.yelp_url ||
        GoogYelpShared.buildYelpSearchUrl(payload.place_name, payload.place_address),
      yelp_review_id: payload.yelp_review_id || "",
      yelp_date: payload.yelp_date || "",
      yelp_status: yelpStatus,
      yelp_synced_sig: yelpStatus === "posted" ? sig : "",
      google_maps_url:
        payload.google_maps_url ||
        GoogYelpShared.buildGoogleMapsSearchUrl(
          payload.place_name,
          payload.place_address
        ),
      google_write_review_url: payload.google_write_review_url || "",
      google_date: payload.google_date || "",
      google_status: googleStatus,
      google_synced_sig: googleStatus === "posted" ? sig : "",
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
    const prev = store.reviews[idx];
    const sig = GoogYelpShared.computeContentSignature(prev.rating, prev.review_text);
    const next = {
      ...prev,
      ...updates,
      updated_at: new Date().toISOString(),
    };
    if (updates.yelp_status === "posted") next.yelp_synced_sig = sig;
    if (updates.google_status === "posted") next.google_synced_sig = sig;
    store.reviews[idx] = next;
    await saveReviews(store.reviews);
  }

  if (store.settings.sync_with_hub && reviewId) {
    await hubFetch(`/api/reviews/${encodeURIComponent(reviewId)}`, {
      method: "PATCH",
      body: JSON.stringify(updates),
    });
  }
}

async function launchCrossPost(
  rawReview,
  modeOverride,
  thresholdOverride,
  targetOverride = "google"
) {
  const store = await getStore();
  const target = targetOverride === "yelp" ? "yelp" : "google";
  const mode = modeOverride || store.settings.submission_mode || "prefill";
  const threshold = Number(
    thresholdOverride ?? store.settings.auto_submit_threshold ?? 0.85
  );

  const statusField = target === "yelp" ? "yelp_status" : "google_status";
  let saved = await upsertLocalReview({
    ...rawReview,
    [statusField]: "in_progress",
    last_error: "",
  });
  const syncRes = await syncReviewToHub(saved);
  saved = syncRes.review;

  if (target === "google" && syncRes.synced && !saved.google_write_review_url) {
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
    target === "yelp"
      ? saved.yelp_url ||
        GoogYelpShared.buildYelpSearchUrl(saved.place_name, saved.place_address)
      : saved.google_write_review_url ||
        saved.google_maps_url ||
        GoogYelpShared.buildGoogleMapsSearchUrl(saved.place_name, saved.place_address);

  const tab = await chrome.tabs.create({ url: targetUrl, active: true });
  const current = await getStore();
  const tabTasks = { ...current.tabTasks };
  tabTasks[String(tab.id)] = {
    review: { ...saved, review_text: textToPost },
    target,
    mode,
    threshold,
    directWriteUrl:
      target === "google"
        ? Boolean(saved.google_write_review_url)
        : Boolean(saved.yelp_url && saved.yelp_url.includes("/biz/")),
    createdAt: Date.now(),
    state: "starting",
  };
  await chrome.storage.local.set({ tabTasks });
  return { ok: true, tabId: tab.id, review: saved, synced: syncRes.synced, target };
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
        message.threshold,
        message.target || "google"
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
      const target = message.target || task?.target || "google";

      if (reviewId) {
        const statusField = target === "yelp" ? "yelp_status" : "google_status";
        const updates = {
          [statusField]: message.status,
          last_error: message.last_error || "",
          match_confidence:
            message.match_confidence ?? task?.review?.match_confidence ?? 0,
        };
        if (message.yelp_url) updates.yelp_url = message.yelp_url;
        if (message.google_maps_url) updates.google_maps_url = message.google_maps_url;
        await updateStatusBoth(reviewId, updates);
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
      let reviews = store.reviews;
      if (hubHealth && hubHealth.ok) {
        const remote = await hubFetch("/api/reviews?status=all");
        if (remote && Array.isArray(remote.reviews)) {
          reviews = remote.reviews;
        }
      }
      sendResponse({
        reviews,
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

    if (message.type === "FETCH_REVIEW_PHOTOS") {
      const urls = Array.isArray(message.photos) ? message.photos : [];
      const files = [];
      for (let i = 0; i < urls.length; i += 1) {
        const rawUrl = String(urls[i] || "").trim();
        if (!rawUrl) continue;
        try {
          if (rawUrl.startsWith("data:")) {
            const mime = rawUrl.slice(5).split(";")[0] || "image/jpeg";
            files.push({ filename: `photo-${i + 1}.jpg`, mimeType: mime, dataUrl: rawUrl });
            continue;
          }
          const fullUrl = rawUrl.startsWith("/") ? `${HUB_BASE}${rawUrl}` : rawUrl;
          const resp = await fetch(fullUrl);
          if (!resp.ok) continue;
          const mimeType = resp.headers.get("Content-Type") || "image/jpeg";
          const buf = await resp.arrayBuffer();
          const bytes = new Uint8Array(buf);
          let binary = "";
          const chunk = 0x8000;
          for (let j = 0; j < bytes.length; j += chunk) {
            binary += String.fromCharCode(...bytes.subarray(j, j + chunk));
          }
          const ext = mimeType.includes("png")
            ? "png"
            : mimeType.includes("webp")
              ? "webp"
              : "jpg";
          const namePart = fullUrl.split("/").pop()?.split("?")[0] || `photo-${i + 1}.${ext}`;
          files.push({
            filename: namePart.includes(".") ? namePart : `${namePart}.${ext}`,
            mimeType,
            dataUrl: `data:${mimeType};base64,${btoa(binary)}`,
          });
        } catch {
          // Skip unreachable photo URLs without blocking review text fill.
        }
      }
      sendResponse({ ok: true, files });
      return;
    }

    sendResponse({ ok: false, error: `Unknown message: ${message.type}` });
  })();

  return true;
});
