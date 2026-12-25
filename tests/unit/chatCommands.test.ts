import test from "node:test";
import assert from "node:assert/strict";
import { CHAT_COMMANDS, parseSlashCommand, resolveSlashCommand, slashCommandSuggestions } from "../../src/chatCommands";

test("slash command parser resolves aliases and keeps arguments", () => {
  const model = parseSlashCommand("/models");
  assert.equal(model?.command.name, "model");
  const renamed = parseSlashCommand("/rename  My session  ");
  assert.equal(renamed?.command.name, "rename");
  assert.equal(renamed?.args, "My session");
  assert.equal(parseSlashCommand("/unknown-command"), null);
  assert.equal(parseSlashCommand("hello /status"), null);
});

test("slash suggestions filter while typing the command name only", () => {
  assert.equal(slashCommandSuggestions("/").length, CHAT_COMMANDS.length);
  assert.deepEqual(slashCommandSuggestions("/sta").map((command) => command.name), ["status"]);
  assert.deepEqual(slashCommandSuggestions("/mod").map((command) => command.name), ["model"]);
  assert.deepEqual(slashCommandSuggestions("/sta already typed").length, 0);
  assert.equal(resolveSlashCommand("btw")?.name, "side");
  assert.equal(resolveSlashCommand("clear")?.name, "new");
});
