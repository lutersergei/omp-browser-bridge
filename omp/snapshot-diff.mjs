// Match equal lines in occurrence order, so duplicate rows are counted, not collapsed.
function lineChanges(before, after) {
  if (before === after) return "No changes in this snapshot window.";
  const old = before ? before.split("\n") : [];
  const next = after ? after.split("\n") : [];
  const positions = new Map();
  for (let i = old.length - 1; i >= 0; i--) {
    const line = old[i];
    const matches = positions.get(line);
    if (matches) matches.push(i);
    else positions.set(line, [i]);
  }
  const retained = new Set();
  const added = [];
  let highest = -1;
  let reordered = false;
  for (const [i, line] of next.entries()) {
    const index = positions.get(line)?.pop();
    if (index === undefined) added.push(`+ ${i + 1}: ${line}`);
    else {
      retained.add(index);
      if (index < highest) reordered = true;
      highest = Math.max(highest, index);
    }
  }
  if (reordered) return `Rows reordered; current window:\n${after}`;
  const removed = old.flatMap((line, i) => retained.has(i) ? [] : [`- ${i + 1}: ${line}`]);
  return [...removed, ...added].join("\n");
}

export class SnapshotHistory {
  #windows = new Map();

  clear() { this.#windows.clear(); }

  observe(key, snap, diff, maxChars = Infinity) {
    const previous = this.#windows.get(key);
    let body = snap.text;
    if (diff) {
      body = previous && snap.documentId && previous.documentId === snap.documentId && previous.url === snap.url
        ? lineChanges(previous.text, snap.text)
        : `New snapshot baseline:\n${snap.text}`;
      if (body.length > maxChars) body = snap.text;
    }
    // A clipped window is not a new baseline: its unread changes must remain visible on retry.
    if (body.length > maxChars) return body;
    this.#windows.delete(key);
    if (snap.documentId && snap.text.length <= 40_000) {
      if (this.#windows.size >= 8) this.#windows.delete(this.#windows.keys().next().value);
      this.#windows.set(key, { documentId: snap.documentId, url: snap.url, text: snap.text });
    }
    return body;
  }
}
