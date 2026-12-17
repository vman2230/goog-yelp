// Bridges the Local Review Hub web dashboard (http://127.0.0.1:8765) with the extension.

window.postMessage({ source: "goog-yelp-extension", type: "EXTENSION_READY" }, "*");

window.addEventListener("message", (event) => {
  if (event.source !== window || !event.data) return;
  if (event.data.source !== "goog-yelp-hub") return;

  const { type, payload } = event.data;

  if (type === "EXTENSION_PING") {
    window.postMessage({ source: "goog-yelp-extension", type: "EXTENSION_PONG" }, "*");
    return;
  }

  if (type === "START_CROSSPOST" && payload?.review) {
    chrome.runtime.sendMessage(
      {
        type: "START_CROSSPOST",
        review: payload.review,
        target: payload.target || "google",
        mode: payload.mode,
        threshold: payload.threshold,
      },
      () => {
        window.postMessage({ source: "goog-yelp-extension", type: "REVIEW_UPDATED" }, "*");
      }
    );
    return;
  }

  if (type === "SETTINGS_UPDATED" && payload) {
    chrome.runtime.sendMessage({ type: "SAVE_SETTINGS", settings: payload });
  }
});
