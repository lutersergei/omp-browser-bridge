const DOWNLOAD_START_GRACE_MS = 500;
let watchingClickDownload = false;

function downloadMatchUrl(raw) {
  if (!raw) return null;
  const url = new URL(raw);
  url.hash = "";
  return url.href;
}

export async function confirmClickDownload(downloads, timeoutMs, clickTarget) {
  if (watchingClickDownload) throw new Error("Another Firefox download click is already being confirmed");
  watchingClickDownload = true;
  const created = new Map();
  let candidateId;
  let wake;
  let revision = 0;
  function notify() {
    revision++;
    wake?.();
  }
  function onCreated(item) {
    created.set(item.id, item);
    notify();
  }
  function onChanged({ id }) {
    if (id === candidateId) notify();
  }
  function onErased(id) {
    if (id === candidateId) notify();
  }
  let timeout;
  let grace;
  const deadlineAt = Date.now() + timeoutMs;
  const deadline = new Promise((_, reject) => {
    timeout = setTimeout(() => reject(new Error(`No confirmed Firefox download after ${timeoutMs}ms; the click may already have run`)), timeoutMs);
  });
  try {
    downloads.onCreated.addListener(onCreated);
    downloads.onChanged.addListener(onChanged);
    downloads.onErased.addListener(onErased);
    const { documentUrl, expectedUrl, clickedAt, incognito, cookieStoreId } = await Promise.race([clickTarget(deadlineAt), deadline]);
    const source = downloadMatchUrl(documentUrl);
    const expected = downloadMatchUrl(expectedUrl);
    let graceElapsed = false;
    for (;;) {
      const changed = new Promise((resolve) => { wake = resolve; });
      const before = revision;
      for (const [id, item] of created) {
        created.delete(id);
        if (!(Date.parse(item.startTime) >= clickedAt) || item.incognito !== incognito ||
            (cookieStoreId && item.cookieStoreId !== cookieStoreId) || item.byExtensionId) continue;
        const sameUrl = downloadMatchUrl(item.url) === expected;
        const referrer = downloadMatchUrl(item.referrer);
        // Firefox exposes no initiating tab ID. Neither timing nor a source URL alone proves association.
        if (referrer && referrer !== source) continue;
        const sameSource = referrer === source;
        if (!sameUrl && !sameSource) continue;
        if (!sameUrl || !sameSource || candidateId !== undefined) {
          throw new Error("Ambiguous Firefox download: could not tie exactly one download to the click");
        }
        candidateId = id;
        grace = setTimeout(() => { graceElapsed = true; notify(); }, DOWNLOAD_START_GRACE_MS);
      }
      if (candidateId !== undefined && graceElapsed) {
        const [item] = await Promise.race([downloads.search({ id: candidateId }), deadline]);
        if (before !== revision) continue;
        if (!item) throw new Error("The matching Firefox download was removed before confirmation");
        if (item.state === "complete" || item.state === "interrupted") {
          if (item.state === "complete" && (!item.exists || !item.filename || item.fileSize < 0)) {
            throw new Error("Firefox reported completion but did not confirm the downloaded file and size");
          }
          return {
            id: item.id,
            status: item.state,
            path: item.filename || null,
            size: item.fileSize >= 0 ? item.fileSize : null,
            bytesReceived: item.bytesReceived,
            error: item.error || null,
          };
        }
      }
      await Promise.race([changed, deadline]);
    }
  } finally {
    clearTimeout(timeout);
    clearTimeout(grace);
    downloads.onCreated.removeListener(onCreated);
    downloads.onChanged.removeListener(onChanged);
    downloads.onErased.removeListener(onErased);
    watchingClickDownload = false;
  }
}
