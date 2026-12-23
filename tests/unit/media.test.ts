import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { mediaKind, mediaMime, parseByteRange, resolveProjectMedia } from "../../electron/media";

test("media kinds and MIME types cover common photos and videos", () => {
  assert.equal(mediaKind("photo.PNG"), "image");
  assert.equal(mediaKind("clip.mp4"), "video");
  assert.equal(mediaKind("sound.mp3"), "audio");
  assert.equal(mediaKind("notes.txt"), null);
  assert.equal(mediaMime("clip.webm"), "video/webm");
  assert.equal(mediaMime("unknown.bin"), "application/octet-stream");
});

test("parseByteRange handles open, closed, suffix and invalid ranges", () => {
  assert.equal(parseByteRange(undefined, 100), undefined);
  assert.deepEqual(parseByteRange("bytes=0-9", 100), { start: 0, end: 9 });
  assert.deepEqual(parseByteRange("bytes=10-", 100), { start: 10, end: 99 });
  assert.deepEqual(parseByteRange("bytes=-10", 100), { start: 90, end: 99 });
  assert.deepEqual(parseByteRange("bytes=90-200", 100), { start: 90, end: 99 });
  assert.equal(parseByteRange("bytes=200-300", 100), "invalid");
  assert.equal(parseByteRange("bytes=10-5", 100), "invalid");
  assert.equal(parseByteRange("items=0-1", 100), "invalid");
  assert.equal(parseByteRange("bytes=0-", 0), "invalid");
});

test("resolveProjectMedia resolves project files and rejects traversal", async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "opencode-media-"));
  const project = path.join(workspace, "demo");
  try {
    await mkdir(path.join(project, "renders"), { recursive: true });
    const mediaPath = path.join(project, "renders", "preview.png");
    await writeFile(mediaPath, Buffer.from([1, 2, 3, 4]));
    await writeFile(path.join(project, "notes.txt"), "not media");
    await writeFile(path.join(workspace, "secret.png"), Buffer.from([9]));

    const resolved = await resolveProjectMedia(project, "renders/preview.png");
    assert.equal(resolved.kind, "image");
    assert.equal(resolved.mime, "image/png");
    assert.equal(resolved.size, 4);
    assert.equal(resolved.filePath, await (await import("node:fs/promises")).realpath(mediaPath));
    assert.match(resolved.etag, /^"[0-9a-f]+-[0-9a-f]+"$/);

    assert.equal((await resolveProjectMedia(project, "/renders/preview.png")).filePath, resolved.filePath);
    assert.equal((await resolveProjectMedia(project, mediaPath)).filePath, resolved.filePath);

    await assert.rejects(() => resolveProjectMedia(project, "../secret.png"), /outside the project/);
    await assert.rejects(() => resolveProjectMedia(project, "notes.txt"), /Unsupported media type/);
    await assert.rejects(() => resolveProjectMedia(project, "missing.png"));
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
