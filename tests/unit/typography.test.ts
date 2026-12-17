import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

/**
 * Readability invariants for the desktop UI. The interface uses a compact chrome scale, but long
 * chat messages must stay comfortable to read at 100% zoom on a 1920×1080 monitor.
 */
test("chat typography keeps a comfortable reading scale and line height", async () => {
  const css = await readFile(path.join(process.cwd(), "src/style.css"), "utf8");
  const token = (name: string) => {
    const match = new RegExp(`${name}:\\s*([^;]+);`).exec(css);
    assert.ok(match, `missing typography token ${name}`);
    return match[1]!.trim();
  };
  assert.ok(parseFloat(token("--fs-chat")) >= 14, "chat text must be at least 14px");
  assert.ok(parseFloat(token("--lh-chat")) >= 1.65, "long messages need generous line height");
  assert.ok(parseFloat(token("--fs-ui")) >= 13, "primary UI text must be at least 13px");
  assert.ok(parseFloat(token("--fs-sm")) >= 12, "secondary UI text must be at least 12px");
  assert.ok(parseFloat(token("--fs-xs")) >= 11, "metadata text must be at least 11px");
  assert.match(css, /\.message-body pre \{[^}]*font-size:\s*var\(--fs-chat\)/);
  assert.match(css, /\.message-body pre \{[^}]*line-height:\s*var\(--lh-chat\)/);
  assert.match(css, /\.v2-text \{[^}]*font-size:\s*var\(--fs-chat\)/);
  assert.match(css, /\.execution-mode \{[^}]*white-space:\s*nowrap/);
  assert.match(css, /\.sandbox-config-row \.sandbox-config \{[^}]*white-space:\s*nowrap/);
});

test("text palette avoids low-contrast muted colors on dark panels", async () => {
  const css = await readFile(path.join(process.cwd(), "src/style.css"), "utf8");
  for (const legacy of ["#626873", "#5f656f", "#666d77", "#6c727c", "#737b85", "#7f8792"]) {
    assert.ok(!css.includes(legacy), `${legacy} was too faint on the dark background`);
  }
  assert.match(css, /--meta:\s*#[0-9a-f]{6}/);
});
