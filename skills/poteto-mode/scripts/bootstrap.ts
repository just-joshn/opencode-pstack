const scriptsDirectory = import.meta.dir;

export function requireCommander(): void {
  try {
    Bun.resolveSync("commander", scriptsDirectory);
    return;
  } catch {}
  process.stderr.write(
    `watch-pr: cannot find the commander package.\n` +
      `Install the plugin with npm, or run: bun install --cwd ${scriptsDirectory}\n`
  );
  process.exit(1);
}
