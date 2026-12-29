import test from "node:test";
import assert from "node:assert/strict";
import { parseMarkdown, rawMarkdownText } from "../../src/markdownParser";

test("markdown parser renders headings, emphasis, inline code and links", () => {
  const blocks = parseMarkdown([
    "# Heading",
    "",
    "Hello **bold** and *italic* with `code` and [link](https://example.com).",
  ].join("\n"));
  assert.equal(blocks[0]?.kind, "heading");
  assert.equal(blocks[1]?.kind, "paragraph");
  if (blocks[1]?.kind !== "paragraph") return;
  const kinds = blocks[1].children.map((node) => node.kind);
  assert.deepEqual(kinds, ["text", "strong", "text", "em", "text", "code", "text", "link", "text"]);
  const link = blocks[1].children.find((node) => node.kind === "link");
  assert.equal(link?.kind === "link" ? link.href : "", "https://example.com");
});

test("fenced code blocks keep JSON and markdown markers verbatim", () => {
  const json = '{\n  "status": "ok",\n  "items": [1, 2]\n}';
  const blocks = parseMarkdown([
    "Result:",
    "",
    "```json",
    json,
    "```",
    "",
    "Done.",
  ].join("\n"));
  assert.equal(blocks[1]?.kind, "code");
  if (blocks[1]?.kind !== "code") return;
  assert.equal(blocks[1].language, "json");
  assert.equal(blocks[1].text, json);
  assert.equal(blocks[2]?.kind, "paragraph");
});

test("lists, nested lists and blockquotes parse without losing text", () => {
  const blocks = parseMarkdown([
    "- one",
    "  - nested",
    "- two",
    "",
    "1. first",
    "2. second",
    "",
    "> quoted **text**",
  ].join("\n"));
  assert.equal(blocks[0]?.kind, "list");
  if (blocks[0]?.kind !== "list") return;
  assert.equal(blocks[0].ordered, false);
  assert.equal(blocks[0].items.length, 2);
  assert.equal(blocks[0].items[0]?.[0]?.kind, "paragraph");
  assert.equal(blocks[0].items[0]?.some((block) => block.kind === "list"), true, "nested list is preserved");
  assert.equal(blocks[1]?.kind, "list");
  assert.equal(blocks[1]?.kind === "list" ? blocks[1].ordered : false, true);
  assert.equal(blocks[2]?.kind, "blockquote");
});

test("malformed markdown and error-like output stays literal text", () => {
  const source = [
    "Error: unexpected token * in JSON at position 3",
    "Traceback: [not a link](javascript:alert(1))",
    "unclosed **bold and `code",
  ].join("\n");
  assert.doesNotThrow(() => parseMarkdown(source));
  const blocks = parseMarkdown(source);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]?.kind, "paragraph");
  if (blocks[0]?.kind !== "paragraph") return;
  const plain = blocks[0].children.map((node) => node.kind === "text" ? node.text : "").join("");
  assert.match(plain, /unexpected token \* in JSON/);
  assert.match(plain, /\[not a link\]\(javascript:alert\(1\)\)/);
  assert.match(plain, /unclosed \*\*bold and `code/);
  assert.equal(blocks[0].children.some((node) => node.kind === "link"), false, "unsafe link schemes are never parsed as links");
});

test("local media links are parsed for desktop viewing but website URLs stay ordinary links", () => {
  const blocks = parseMarkdown([
    "[Фото](/e/my/agent-job/all%20jobs/project/renders/model-cand-01.webp)",
    "",
    "![Видео](output/demo.mp4)",
    "",
    "[Смотреть S02](<E:/my/agent-job/all jobs/prof-video-creator/joggerstreet_jogger_gpt_2026-12-25_22-14/06_video/generations/s02-previs-local-v4.avi>)",
    "",
    "ocfile://media?project=demo&path=renders%2Fshot.png",
    "",
    "[site](https://example.com/photo.png)",
  ].join("\n"));
  assert.equal(blocks[0]?.kind, "paragraph");
  if (blocks[0]?.kind !== "paragraph") return;
  const photo = blocks[0].children.find((node) => node.kind === "link");
  assert.equal(photo?.kind === "link" ? photo.localMedia?.path : undefined, "/e/my/agent-job/all jobs/project/renders/model-cand-01.webp");
  assert.equal(photo?.kind === "link" ? photo.localMedia?.kind : undefined, "image");

  assert.equal(blocks[1]?.kind, "paragraph");
  if (blocks[1]?.kind !== "paragraph") return;
  const video = blocks[1].children.find((node) => node.kind === "link");
  assert.equal(video?.kind === "link" ? video.localMedia?.kind : undefined, "video");
  assert.equal(video?.kind === "link" ? video.localMedia?.path : undefined, "output/demo.mp4");

  assert.equal(blocks[2]?.kind, "paragraph");
  if (blocks[2]?.kind !== "paragraph") return;
  const avi = blocks[2].children.find((node) => node.kind === "link");
  assert.equal(avi?.kind === "link" ? avi.localMedia?.kind : undefined, "video");
  assert.equal(avi?.kind === "link" ? avi.localMedia?.path : undefined, "E:/my/agent-job/all jobs/prof-video-creator/joggerstreet_jogger_gpt_2026-12-25_22-14/06_video/generations/s02-previs-local-v4.avi");

  assert.equal(blocks[3]?.kind, "paragraph");
  if (blocks[3]?.kind !== "paragraph") return;
  const ocfile = blocks[3].children.find((node) => node.kind === "link");
  assert.equal(ocfile?.kind === "link" ? ocfile.localMedia?.project : undefined, "demo");
  assert.equal(ocfile?.kind === "link" ? ocfile.localMedia?.path : undefined, "renders/shot.png");

  assert.equal(blocks[4]?.kind, "paragraph");
  if (blocks[4]?.kind !== "paragraph") return;
  const website = blocks[4].children.find((node) => node.kind === "link");
  assert.equal(website?.kind === "link" ? website.localMedia : undefined, undefined);
  assert.equal(website?.kind === "link" ? website.href : undefined, "https://example.com/photo.png");
});

test("copy helper returns the raw markdown text parts only", () => {
  const raw = rawMarkdownText([
    { kind: "text", text: "**answer**" },
    { kind: "tool", text: "ignored" },
    { kind: "text", text: "```json\n{\"a\":1}\n```" },
  ]);
  assert.equal(raw, "**answer**\n\n```json\n{\"a\":1}\n```");
});
