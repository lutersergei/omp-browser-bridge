const DOWNLOAD_START_GRACE_MS = 500;
const MIME_EXTENSIONS = {
  "text/csv": "csv",
  "application/json": "json",
  "text/plain": "txt",
  "application/pdf": "pdf",
  "text/html": "html",
  "application/zip": "zip",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "application/xml": "xml",
  "text/xml": "xml",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-excel": "xls",
};
let watchingClickDownload = false;

function downloadMatchUrl(raw) {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

function originOf(raw) {
  if (!raw) return null;
  try {
    const origin = new URL(raw).origin;
    return origin && origin !== "null" ? origin : null;
  } catch {
    return null;
  }
}

function blobOriginOf(raw) {
  if (typeof raw !== "string" || !raw.startsWith("blob:")) return null;
  return originOf(raw.slice(5));
}

export function sanitizeDownloadFilename(raw, mimeType = "") {
  const normalizedMime = typeof mimeType === "string" ? mimeType.split(";")[0].trim().toLowerCase() : "";
  const fallbackExt = MIME_EXTENSIONS[normalizedMime] || "bin";
  let name = typeof raw === "string" ? raw : "";
  // Strip any directory components regardless of platform separator.
  name = name.split(/[/\\]/).filter(Boolean).pop() || "";
  name = name.replace(/[\x00-\x1f\x7f<>:"|?*]/g, "_").trim();
  name = name.replace(/^\.+/, "").trim();
  if (!name || name === "." || name === "..") {
    return `download.${fallbackExt}`;
  }
  if (name.length > 180) {
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : "";
    name = `${name.slice(0, 180 - ext.length)}${ext}`;
  }
  return name;
}

function formatDownloadResult(item, fallbackMime = "") {
  const out = {
    id: item.id,
    status: item.state,
    path: item.filename || null,
    size: item.fileSize >= 0 ? item.fileSize : null,
    bytesReceived: item.bytesReceived,
    error: item.error || null,
  };
  const mime = (typeof item.mime === "string" && item.mime.trim()) || (typeof fallbackMime === "string" && fallbackMime.trim()) || "";
  if (mime) out.mimeType = mime;
  return out;
}

async function saveCapturedDownload(downloads, captured, raceAgainst, urlApi = URL) {
  if (typeof downloads.download !== "function") {
    throw new Error("Firefox downloads.download API is unavailable");
  }
  const bytes = captured.bytes instanceof Uint8Array ? captured.bytes : new Uint8Array(captured.bytes);
  const mimeType = typeof captured.mimeType === "string" && captured.mimeType.trim()
    ? captured.mimeType.split(";")[0].trim().toLowerCase()
    : "application/octet-stream";
  const filename = sanitizeDownloadFilename(captured.filename, mimeType);
  const blob = new Blob([bytes], { type: mimeType });
  const objectUrl = urlApi.createObjectURL(blob);

  let downloadId;
  let wake;
  function onChanged({ id }) {
    if (id === downloadId) wake?.();
  }
  function onErased(id) {
    if (id === downloadId) wake?.();
  }
  downloads.onChanged.addListener(onChanged);
  downloads.onErased.addListener(onErased);
  try {
    // Explicit saveAs: false bypasses browser.download.useDownloadDir = false in Firefox/Zen.
    downloadId = await Promise.race([
      downloads.download({
        url: objectUrl,
        filename,
        saveAs: false,
        conflictAction: "uniquify",
      }),
      ...raceAgainst,
    ]);
    for (;;) {
      const changed = new Promise((resolve) => { wake = resolve; });
      const [item] = await Promise.race([downloads.search({ id: downloadId }), ...raceAgainst]);
      if (!item) throw new Error("The captured Firefox download was removed before confirmation");
      if (item.state === "complete" || item.state === "interrupted") {
        if (item.state === "complete" && (!item.exists || !item.filename || item.fileSize < 0)) {
          throw new Error("Firefox reported completion but did not confirm the downloaded file and size");
        }
        return formatDownloadResult(item, mimeType);
      }
      await Promise.race([changed, ...raceAgainst]);
    }
  } finally {
    downloads.onChanged.removeListener(onChanged);
    downloads.onErased.removeListener(onErased);
    try {
      urlApi.revokeObjectURL(objectUrl);
    } catch {}
  }
}

function matchesUnscopedDownload(item, source, documentOrigin) {
  let itemUrl;
  try {
    itemUrl = new URL(item.url);
  } catch {
    return false;
  }
  const referrer = downloadMatchUrl(item.referrer);
  if (referrer && referrer !== source) return false;
  if (itemUrl.protocol === "http:" || itemUrl.protocol === "https:") {
    return referrer === source;
  }
  if (itemUrl.protocol === "blob:") {
    const blobOrigin = blobOriginOf(item.url);
    return !!blobOrigin && !!documentOrigin && blobOrigin === documentOrigin;
  }
  if (itemUrl.protocol === "data:") {
    return !referrer || referrer === source;
  }
  return false;
}

export async function confirmClickDownload(downloads, timeoutMs, clickTarget, opts = {}) {
  if (watchingClickDownload) throw new Error("Another Firefox download click is already being confirmed");
  watchingClickDownload = true;
  const created = new Map();
  let candidateId;
  let wake;
  let revision = 0;
  let expectExactUrl = true;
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
    timeout = setTimeout(() => {
      const hint = expectExactUrl
        ? ""
        : " (if browser.download.useDownloadDir is false and the page used a detached link or server download, Firefox may be waiting on a Save File dialog)";
      reject(new Error(`No confirmed Firefox download after ${timeoutMs}ms; the click may already have run${hint}`));
    }, timeoutMs);
  });
  const raceAgainst = opts.abortPromise ? [deadline, opts.abortPromise] : [deadline];
  let capturedAsync = null;
  let capturedError = null;
  if (opts.capturedPromise) {
    Promise.resolve(opts.capturedPromise).then(
      (payload) => {
        if (payload) {
          capturedAsync = payload;
          notify();
        }
      },
      (err) => {
        capturedError = err;
        notify();
      },
    );
  }
  try {
    downloads.onCreated.addListener(onCreated);
    downloads.onChanged.addListener(onChanged);
    downloads.onErased.addListener(onErased);
    const clicked = await Promise.race([clickTarget(deadlineAt), ...raceAgainst]);
    const { documentUrl, expectedUrl, clickedAt, incognito, cookieStoreId, captured } = clicked;
    expectExactUrl = !!expectedUrl;
    if (captured) {
      return await saveCapturedDownload(downloads, captured, raceAgainst, opts.urlApi);
    }
    const source = downloadMatchUrl(documentUrl);
    const documentOrigin = originOf(documentUrl);
    const expected = expectedUrl ? downloadMatchUrl(expectedUrl) : null;
    let graceElapsed = false;
    for (;;) {
      if (capturedError) throw capturedError;
      if (capturedAsync && candidateId === undefined) {
        return await saveCapturedDownload(downloads, capturedAsync, raceAgainst, opts.urlApi);
      }
      const changed = new Promise((resolve) => { wake = resolve; });
      const before = revision;
      for (const [id, item] of created) {
        created.delete(id);
        if (!(Date.parse(item.startTime) >= clickedAt) || item.incognito !== incognito ||
            (cookieStoreId && item.cookieStoreId !== cookieStoreId) || item.byExtensionId) continue;
        if (expected !== null) {
          const sameUrl = downloadMatchUrl(item.url) === expected;
          const referrer = downloadMatchUrl(item.referrer);
          // Firefox exposes no initiating tab ID. Neither timing nor a source URL alone proves association.
          if (referrer && referrer !== source) continue;
          const sameSource = referrer === source;
          if (!sameUrl && !sameSource) continue;
          if (!sameUrl || !sameSource || candidateId !== undefined) {
            throw new Error("Ambiguous Firefox download: could not tie exactly one download to the click");
          }
        } else {
          if (!matchesUnscopedDownload(item, source, documentOrigin)) continue;
          if (candidateId !== undefined) {
            throw new Error("Ambiguous Firefox download: could not tie exactly one download to the click");
          }
        }
        candidateId = id;
        grace = setTimeout(() => { graceElapsed = true; notify(); }, DOWNLOAD_START_GRACE_MS);
      }
      if (candidateId !== undefined && graceElapsed) {
        const [item] = await Promise.race([downloads.search({ id: candidateId }), ...raceAgainst]);
        if (before !== revision) continue;
        if (!item) throw new Error("The matching Firefox download was removed before confirmation");
        if (item.state === "complete" || item.state === "interrupted") {
          if (item.state === "complete" && (!item.exists || !item.filename || item.fileSize < 0)) {
            throw new Error("Firefox reported completion but did not confirm the downloaded file and size");
          }
          return formatDownloadResult(item);
        }
      }
      await Promise.race([changed, ...raceAgainst]);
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
