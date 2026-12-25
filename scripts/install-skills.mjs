// Installs or updates symlinks for the zen-bridge skill across agent skill directories.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SKILL_NAME = "zen-bridge";

export function resolveRoot() {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, "..");
}

export function getSkillTargets(home = os.homedir()) {
  const canonical = path.join(home, ".agents", "skills", SKILL_NAME);
  const providers = [
    { name: "gemini", root: path.join(home, ".gemini"), link: path.join(home, ".gemini", "config", "skills", SKILL_NAME) },
    { name: "codex", root: path.join(home, ".codex"), link: path.join(home, ".codex", "skills", SKILL_NAME) },
    { name: "claude", root: path.join(home, ".claude"), link: path.join(home, ".claude", "skills", SKILL_NAME) },
  ];
  const ompManaged = path.join(home, ".omp", "agent", "managed-skills", SKILL_NAME);
  const cliBin = path.join(home, ".local", "bin", "zen-bridge");
  return { canonical, providers, ompManaged, cliBin };
}

function lstatOrNull(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch {
    return null;
  }
}

function ensureSymlink(linkPath, targetPath, { dryRun = false, force = false } = {}) {
  const stat = lstatOrNull(linkPath);
  if (stat) {
    if (stat.isSymbolicLink()) {
      const current = fs.readlinkSync(linkPath);
      const resolvedCurrent = path.resolve(path.dirname(linkPath), current);
      if (resolvedCurrent === path.resolve(targetPath)) {
        return { path: linkPath, target: targetPath, status: "unchanged" };
      }
      if (!dryRun) {
        fs.unlinkSync(linkPath);
        fs.symlinkSync(targetPath, linkPath);
      }
      return { path: linkPath, target: targetPath, status: "updated" };
    }
    if (!force) {
      return {
        path: linkPath,
        target: targetPath,
        status: "skipped",
        reason: "existing non-symlink path (pass --force to replace)",
      };
    }
    if (!dryRun) {
      fs.rmSync(linkPath, { recursive: true, force: true });
      fs.symlinkSync(targetPath, linkPath);
    }
    return { path: linkPath, target: targetPath, status: "replaced" };
  }
  if (!dryRun) {
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });
    fs.symlinkSync(targetPath, linkPath);
  }
  return { path: linkPath, target: targetPath, status: "created" };
}

export function installSkills(options = {}) {
  const root = options.root || resolveRoot();
  const home = options.home || os.homedir();
  const dryRun = !!options.dryRun;
  const force = !!options.force;
  const all = !!options.all;
  const syncOmp = !!options.syncOmp;
  const withCli = !!options.withCli;
  const silent = !!options.silent;

  const sourceSkill = path.join(root, "agy", "skills", SKILL_NAME);
  if (!fs.existsSync(path.join(sourceSkill, "SKILL.md"))) {
    throw new Error(`Skill source not found at ${sourceSkill}`);
  }

  const { canonical, providers, ompManaged, cliBin } = getSkillTargets(home);
  const actions = [];
  const warnings = [];

  actions.push(ensureSymlink(canonical, sourceSkill, { dryRun, force }));

  for (const provider of providers) {
    if (!all && !fs.existsSync(provider.root)) continue;
    actions.push(ensureSymlink(provider.link, canonical, { dryRun, force }));
  }

  const ompStat = lstatOrNull(ompManaged);
  if (syncOmp) {
    actions.push(ensureSymlink(ompManaged, canonical, { dryRun, force: true }));
  } else if (ompStat && !ompStat.isSymbolicLink()) {
    warnings.push(`Outdated non-symlink copy found at ${ompManaged} (pass --sync-omp to replace with symlink)`);
  }

  if (withCli) {
    const cliSource = path.join(root, "omp", "zen-bridge.ts");
    actions.push(ensureSymlink(cliBin, cliSource, { dryRun, force }));
  }

  if (!silent) {
    console.log(`${dryRun ? "[dry-run] " : ""}zen-bridge skill links:`);
    for (const a of actions) {
      const note = a.reason ? ` (${a.reason})` : "";
      console.log(`  ${a.status.padEnd(9)} ${a.path} -> ${a.target}${note}`);
    }
    for (const w of warnings) console.warn(`  warning:  ${w}`);
  }

  return { success: true, sourceSkill, canonical, actions, warnings };
}

export function uninstallSkills(options = {}) {
  const home = options.home || os.homedir();
  const dryRun = !!options.dryRun;
  const silent = !!options.silent;

  const { canonical, providers, ompManaged } = getSkillTargets(home);
  const candidates = [...providers.map((p) => p.link), ompManaged, canonical];
  const removed = [];

  for (const linkPath of candidates) {
    const stat = lstatOrNull(linkPath);
    if (!stat || !stat.isSymbolicLink()) continue;
    if (!dryRun) fs.unlinkSync(linkPath);
    removed.push(linkPath);
  }

  if (!silent) {
    console.log(`${dryRun ? "[dry-run] " : ""}Removed zen-bridge skill symlinks: ${removed.length ? removed.join(", ") : "none"}`);
  }
  return { success: true, removed };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const args = new Set(process.argv.slice(2));
  const opts = {
    dryRun: args.has("--dry-run"),
    force: args.has("--force"),
    all: args.has("--all"),
    syncOmp: args.has("--sync-omp"),
    withCli: args.has("--with-cli"),
  };
  try {
    if (args.has("--uninstall")) uninstallSkills(opts);
    else installSkills(opts);
  } catch (err) {
    console.error(`Skill installation failed: ${err.message}`);
    process.exit(1);
  }
}
