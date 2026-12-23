(function (root) {
  const STREET_SUFFIXES = {
    st: "street",
    str: "street",
    ave: "avenue",
    av: "avenue",
    blvd: "boulevard",
    rd: "road",
    dr: "drive",
    ln: "lane",
    ct: "court",
    pl: "place",
    pkwy: "parkway",
    hwy: "highway",
    sq: "square",
    n: "north",
    s: "south",
    e: "east",
    w: "west",
  };

  function normalizeText(value) {
    if (!value) return "";
    return String(value)
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function tokenizeAddress(address) {
    const tokens = normalizeText(address).split(" ").filter(Boolean);
    return new Set(tokens.map((t) => STREET_SUFFIXES[t] || t));
  }

  function tokenJaccard(setA, setB) {
    if (!setA.size || !setB.size) return 0;
    let intersection = 0;
    for (const item of setA) {
      if (setB.has(item)) intersection += 1;
    }
    const union = new Set([...setA, ...setB]).size;
    return union ? intersection / union : 0;
  }

  function scorePlaceMatch(srcName, srcAddr, candName, candAddr) {
    const aName = normalizeText(srcName);
    const bName = normalizeText(candName);
    if (!aName || !bName) return 0;

    let nameScore = 0;
    if (aName === bName) {
      nameScore = 1.0;
    } else if (aName.includes(bName) || bName.includes(aName)) {
      const shorter = Math.min(aName.length, bName.length);
      const longer = Math.max(aName.length, bName.length);
      nameScore = 0.78 + 0.17 * (shorter / longer);
    } else {
      nameScore = tokenJaccard(
        new Set(aName.split(" ")),
        new Set(bName.split(" "))
      );
    }

    const srcAddrTokens = tokenizeAddress(srcAddr);
    const candAddrTokens = tokenizeAddress(candAddr);
    if (!srcAddrTokens.size || !candAddrTokens.size) {
      return Number(Math.min(0.75, nameScore * 0.75).toFixed(3));
    }

    let addrScore = tokenJaccard(srcAddrTokens, candAddrTokens);
    const srcNums = [...srcAddrTokens].filter((t) => /^\d+$/.test(t));
    const candNums = new Set([...candAddrTokens].filter((t) => /^\d+$/.test(t)));
    if (srcNums.length && candNums.size && !srcNums.some((n) => candNums.has(n))) {
      addrScore *= 0.4;
    }

    const combined = 0.6 * nameScore + 0.4 * addrScore;
    return Number(Math.max(0, Math.min(1, combined)).toFixed(3));
  }

  function buildGoogleMapsSearchUrl(placeName, placeAddress) {
    const query = [placeName, placeAddress]
      .map((s) => (s || "").trim())
      .filter(Boolean)
      .join(" ");
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
  }

  function buildYelpSearchUrl(placeName, placeAddress) {
    const params = new URLSearchParams({ find_desc: (placeName || "").trim() });
    if (placeAddress && placeAddress.trim()) {
      params.set("find_loc", placeAddress.trim());
    }
    return `https://www.yelp.com/search?${params.toString()}`;
  }

  function computeDedupeKey(review) {
    if (review.yelp_review_id) return `yelp_rid:${String(review.yelp_review_id).trim()}`;
    if (review.google_review_id) return `google_rid:${String(review.google_review_id).trim()}`;
    if (review.yelp_url && String(review.yelp_url).includes("/biz/")) {
      const clean = String(review.yelp_url).trim().split("?")[0].replace(/\/+$/, "").toLowerCase();
      return `yelp_url:${clean}`;
    }
    if (review.google_place_id) return `google_pid:${String(review.google_place_id).trim()}`;
    return `place:${normalizeText(review.place_name)}|${normalizeText(review.place_address)}`;
  }

  function computeContentSignature(rating, reviewText) {
    return `${Number(rating) || 0}::${String(reviewText || "").replace(/\s+/g, " ").trim()}`;
  }

  function dataUrlToFile(dataUrl, filename, mimeType) {
    const parts = String(dataUrl || "").split(",");
    const bstr = atob(parts[1] || "");
    const u8 = new Uint8Array(bstr.length);
    for (let i = 0; i < bstr.length; i += 1) {
      u8[i] = bstr.charCodeAt(i);
    }
    return new File([u8], filename || "photo.jpg", {
      type: mimeType || "image/jpeg",
      lastModified: Date.now(),
    });
  }

  async function attachReviewPhotos(photos, findInputFn) {
    if (!Array.isArray(photos) || !photos.length) {
      return { attachedCount: 0, totalCount: 0 };
    }
    if (typeof chrome === "undefined" || !chrome.runtime?.sendMessage) {
      return { attachedCount: 0, totalCount: photos.length };
    }
    const resp = await chrome.runtime.sendMessage({
      type: "FETCH_REVIEW_PHOTOS",
      photos,
    });
    const fetched = resp?.ok && Array.isArray(resp.files) ? resp.files : [];
    if (!fetched.length) {
      return { attachedCount: 0, totalCount: photos.length };
    }

    const locateInput = () =>
      (typeof findInputFn === "function" ? findInputFn() : null) ||
      document.querySelector('input[type="file"][accept*="image"]') ||
      document.querySelector('input[type="file"]');

    let fileInput = locateInput();
    if (!fileInput) {
      await new Promise((r) => setTimeout(r, 700));
      fileInput = locateInput();
    }
    if (!fileInput || typeof DataTransfer === "undefined") {
      return { attachedCount: 0, totalCount: fetched.length };
    }

    const dt = new DataTransfer();
    for (const item of fetched) {
      dt.items.add(dataUrlToFile(item.dataUrl, item.filename, item.mimeType));
    }
    fileInput.files = dt.files;
    fileInput.dispatchEvent(new Event("input", { bubbles: true }));
    fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    return { attachedCount: dt.files.length, totalCount: fetched.length };
  }

  root.GoogYelpShared = {
    normalizeText,
    scorePlaceMatch,
    buildGoogleMapsSearchUrl,
    buildYelpSearchUrl,
    computeDedupeKey,
    computeContentSignature,
    attachReviewPhotos,
  };
})(typeof globalThis !== "undefined" ? globalThis : self);
