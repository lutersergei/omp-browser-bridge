/**
 * @template {{ url?: string, title?: string }} T
 * @param {T[]} tabs
 * @param {string} target
 * @param {(tab: T) => string} tabLine
 */
export function findMatchingTab(tabs, target, tabLine) {
  const query = target.toLowerCase().trim();
  if (!query) return undefined;
  const matches = tabs.filter((tab) => tab.url?.toLowerCase().includes(query) || tab.title?.toLowerCase().includes(query));
  if (matches.length > 1) {
    const candidates = matches.slice(0, 10).map(tabLine).join("\n");
    const more = matches.length > 10 ? `\n… and ${matches.length - 10} more; list tabs to see them.` : "";
    throw new Error(`Multiple tabs match ${JSON.stringify(target)}. Pass an explicit tabId:\n${candidates}${more}`);
  }
  return matches[0];
}

export class TabSelection {
  /** @type {number | undefined} */
  #current;
  #revision = 0;

  get current() { return this.#current; }
  get revision() { return this.#revision; }

  /** @param {number | undefined} tabId */
  replace(tabId) {
    this.#current = tabId;
    this.#revision++;
  }

  /** @param {number} tabId @param {number} revision */
  setFromTool(tabId, revision) {
    if (revision !== this.#revision) return false;
    this.#current = tabId;
    return true;
  }
}
