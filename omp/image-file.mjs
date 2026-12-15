import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const MAX_SAVED_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_SAVED_IMAGE_BASE64 = Math.ceil(MAX_SAVED_IMAGE_BYTES / 3) * 4;
const MIME_TO_FILE = {
  "image/jpeg": "image.jpg",
  "image/png": "image.png",
  "image/webp": "image.webp",
};
const SOURCES = new Set(["http", "blob", "data"]);

function detectSignature(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) return "image/png";
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) return "image/webp";
  return null;
}

/** Validate and persist a bridge-returned image into a private temporary directory (mode 0600). */
export async function writeSavedImage(payload, { baseDir = tmpdir() } = {}) {
  if (!payload || typeof payload !== "object") throw new Error("Bridge returned invalid image payload");
  const { data, size, mimeType, naturalWidth, naturalHeight, source } = payload;
  const filename = Object.hasOwn(MIME_TO_FILE, mimeType) ? MIME_TO_FILE[mimeType] : null;
  if (!filename) throw new Error(`Unsupported image MIME type: ${String(mimeType)}`);
  if (typeof data !== "string" || !data || data.length > MAX_SAVED_IMAGE_BASE64) {
    throw new Error("Image payload is missing or exceeds the 16 MiB limit");
  }
  if (!SOURCES.has(source)) throw new Error(`Unexpected image source: ${String(source)}`);
  const buf = Buffer.from(data, "base64");
  if (!buf.length || buf.length > MAX_SAVED_IMAGE_BYTES || (typeof size === "number" && buf.length !== size)) {
    throw new Error("Decoded image size is invalid or exceeds the 16 MiB limit");
  }
  if (detectSignature(buf) !== mimeType) {
    throw new Error("Decoded image bytes do not match the declared MIME type");
  }
  const dir = await mkdtemp(join(baseDir, "zen-image-"));
  const file = join(dir, filename);
  try {
    await writeFile(file, buf, { mode: 0o600 });
  } catch (err) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
  return {
    status: "complete",
    path: file,
    size: buf.length,
    mimeType,
    naturalWidth,
    naturalHeight,
    source,
  };
}
