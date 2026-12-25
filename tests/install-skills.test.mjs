import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { installSkills, uninstallSkills } from "../scripts/install-skills.mjs";

function makeTempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "zen-bridge-skills-"));
}

test("installSkills links canonical skill and only existing provider roots unless --all", () => {
  const home = makeTempHome();
  try {
    fs.mkdirSync(path.join(home, ".gemini"), { recursive: true });
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    // .codex intentionally absent

    const res = installSkills({ home, silent: true });
    assert.equal(res.success, true);

    const canonical = path.join(home, ".agents", "skills", "zen-bridge");
    const geminiLink = path.join(home, ".gemini", "config", "skills", "zen-bridge");
    const claudeLink = path.join(home, ".claude", "skills", "zen-bridge");
    const codexLink = path.join(home, ".codex", "skills", "zen-bridge");

    assert.equal(fs.lstatSync(canonical).isSymbolicLink(), true);
    assert.equal(fs.existsSync(path.join(canonical, "SKILL.md")), true);
    assert.equal(fs.lstatSync(geminiLink).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(geminiLink), canonical);
    assert.equal(fs.lstatSync(claudeLink).isSymbolicLink(), true);
    assert.equal(fs.existsSync(codexLink), false);

    // Re-running is idempotent.
    const second = installSkills({ home, silent: true });
    assert.ok(second.actions.every((a) => a.status === "unchanged"));

    // --all creates codex link too.
    const third = installSkills({ home, all: true, silent: true });
    assert.equal(fs.lstatSync(codexLink).isSymbolicLink(), true);
    assert.ok(third.actions.some((a) => a.path === codexLink && a.status === "created"));

    // uninstallSkills removes symlinks cleanly.
    const removed = uninstallSkills({ home, silent: true });
    assert.equal(removed.removed.length, 4);
    assert.equal(fs.existsSync(canonical), false);
    assert.equal(fs.existsSync(geminiLink), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("installSkills preserves non-symlink directories unless --force and warns on managed omp copy", () => {
  const home = makeTempHome();
  try {
    const customGemini = path.join(home, ".gemini", "config", "skills", "zen-bridge");
    const ompManaged = path.join(home, ".omp", "agent", "managed-skills", "zen-bridge");
    fs.mkdirSync(customGemini, { recursive: true });
    fs.writeFileSync(path.join(customGemini, "SKILL.md"), "custom");
    fs.mkdirSync(ompManaged, { recursive: true });
    fs.writeFileSync(path.join(ompManaged, "SKILL.md"), "stale");

    const res = installSkills({ home, silent: true });
    assert.ok(res.actions.some((a) => a.path === customGemini && a.status === "skipped"));
    assert.equal(fs.lstatSync(customGemini).isSymbolicLink(), false);
    assert.equal(res.warnings.length, 1);
    assert.match(res.warnings[0], /managed-skills/);

    // --force + --sync-omp replaces both with symlinks.
    const forced = installSkills({ home, force: true, syncOmp: true, silent: true });
    assert.ok(forced.actions.some((a) => a.path === customGemini && a.status === "replaced"));
    assert.equal(fs.lstatSync(customGemini).isSymbolicLink(), true);
    assert.equal(fs.lstatSync(ompManaged).isSymbolicLink(), true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
