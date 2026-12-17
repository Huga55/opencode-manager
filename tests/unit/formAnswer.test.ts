import test from "node:test";
import assert from "node:assert/strict";
import {
  buildFormAnswer,
  formCustomDraftKey,
  isFormFieldActive,
  parseFormFields,
} from "../../src/formAnswer";

test("choice fields submit option.value, not the visible label", () => {
  const fields = parseFormFields([{
    key: "choice",
    type: "string",
    required: true,
    options: [
      { value: "open-project", label: "Открыть проект" },
      { value: "skip", label: "Пропустить" },
    ],
  }]);
  const valid = buildFormAnswer(fields, { choice: "open-project" });
  assert.deepEqual(valid.errors, []);
  assert.deepEqual(valid.answer, { choice: "open-project" });

  // Regression: free text/label used to hit HTTP 400 "Invalid option for form field: choice".
  const labelInsteadOfValue = buildFormAnswer(fields, { choice: "Открыть проект" });
  assert.equal(labelInsteadOfValue.errors[0]?.key, "choice");
  assert.match(labelInsteadOfValue.errors[0]?.message ?? "", /available option/);
  assert.deepEqual(labelInsteadOfValue.answer, {});
});

test("typed form fields are serialized to the exact JSON answer types", () => {
  const fields = parseFormFields([
    { key: "name", type: "string", required: true, maxLength: 20 },
    { key: "count", type: "integer", required: true, minimum: 1 },
    { key: "ratio", type: "number" },
    { key: "confirm", type: "boolean", required: true },
    { key: "tags", type: "multiselect", options: [{ value: "a" }, { value: "b" }] },
    { key: "external", type: "external", url: "https://example.com" },
    { key: "optional", type: "string" },
  ]);
  const built = buildFormAnswer(fields, {
    name: "demo",
    count: "3",
    ratio: "1.5",
    confirm: false,
    tags: ["a"],
    external: true,
  });
  assert.deepEqual(built.errors, []);
  assert.deepEqual(built.answer, {
    name: "demo",
    count: 3,
    ratio: 1.5,
    confirm: false,
    tags: ["a"],
    external: true,
  });

  const invalid = buildFormAnswer(fields, { name: "demo", count: "3.5", confirm: "maybe", tags: ["a"], external: false });
  assert.deepEqual(invalid.errors.map((error) => error.key), ["count", "confirm", "external"]);
});

test("custom values and conditional fields follow the form schema", () => {
  const fields = parseFormFields([
    {
      key: "mode",
      type: "string",
      required: true,
      options: [{ value: "preset", label: "Preset" }],
      custom: true,
    },
    {
      key: "details",
      type: "string",
      required: true,
      when: [{ key: "mode", op: "eq", value: "custom" }],
    },
    { key: "hidden", type: "string", hidden: true },
  ]);
  assert.equal(isFormFieldActive(fields[1]!, fields, { mode: "preset" }), false);
  assert.equal(isFormFieldActive(fields[1]!, fields, { mode: "custom" }), true);

  const custom = buildFormAnswer(fields, {
    [formCustomDraftKey("mode")]: "custom",
    details: "extra",
  });
  assert.deepEqual(custom.errors, []);
  assert.deepEqual(custom.answer, { mode: "custom", details: "extra" });

  const preset = buildFormAnswer(fields, { mode: "preset" });
  assert.deepEqual(preset.errors, [], "inactive required detail field is skipped");
  assert.deepEqual(preset.answer, { mode: "preset" });
});

test("parseFormFields tolerates malformed events and normalizes string options", () => {
  const fields = parseFormFields([
    null,
    { title: "missing key" },
    { key: "single", type: "string", options: ["one", "two"] },
    { key: "defaulted", type: "boolean", default: true },
  ]);
  assert.deepEqual(fields.map((field) => field.key), ["single", "defaulted"]);
  assert.deepEqual(fields[0]?.options, [{ value: "one", label: "one" }, { value: "two", label: "two" }]);
  const built = buildFormAnswer(fields, {});
  assert.deepEqual(built.answer, { defaulted: true });
});
