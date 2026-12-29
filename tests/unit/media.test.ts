import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { mediaKind, mediaMime, mediaPathCandidates, parseByteRange, resolveProjectMedia } from "../../electron/media";

test("media kinds and MIME types cover common photos and videos", () => {
  assert.equal(mediaKind("photo.PNG"), "image");
  assert.equal(mediaKind("clip.mp4"), "video");
  assert.equal(mediaKind("sound.mp3"), "audio");
  assert.equal(mediaKind("notes.txt"), null);
  assert.equal(mediaMime("clip.webm"), "video/webm");
  assert.equal(mediaKind("clip.avi"), "video");
  assert.equal(mediaMime("clip.avi"), "video/x-msvideo");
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

test("media path candidates map Windows drives, WSL/msys paths and workspace-relative links", () => {
  const root = "E:\\my\\agent-job\\all jobs\\brand-based-photo-reator";
  const relative = "lichi_2026-12-22_15-31/04_model/approved_photo/model-cand-01.webp";
  const msys = "/e/my/agent-job/all jobs/brand-based-photo-reator/lichi_2026-12-22_15-31/04_model/approved_photo/model-cand-01.webp";
  assert.deepEqual(mediaPathCandidates(root, msys), [relative]);
  assert.deepEqual(mediaPathCandidates(root, `E:\\my\\agent-job\\all jobs\\brand-based-photo-reator\\${relative.replace(/\//g, "\\")}`), [relative]);
  assert.deepEqual(mediaPathCandidates(root, `/mnt/e/my/agent-job/all jobs/brand-based-photo-reator/${relative}`), [relative]);
  assert.deepEqual(mediaPathCandidates(root, `/cygdrive/e/my/agent-job/all jobs/brand-based-photo-reator/${relative}`), [relative]);
  assert.deepEqual(mediaPathCandidates(root, `all jobs/brand-based-photo-reator/${relative}`), [`all jobs/brand-based-photo-reator/${relative}`, relative]);
  assert.deepEqual(mediaPathCandidates("/tmp/demo", "/renders/preview.png"), ["renders/preview.png"]);
  assert.deepEqual(mediaPathCandidates("/tmp/demo", "../secret.png"), ["../secret.png"]);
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
