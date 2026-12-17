/**
 * Typed form answers for OpenCode Chat v2 questions.
 *
 * The server validates the answer object strictly against the form schema:
 * - select-like fields are `type: "string"` with `options: [{ value, label }]`, and the answer
 *   must contain `option.value`, not its visible label/free text;
 * - `number` / `integer` require JS numbers, `boolean` requires a boolean, `multiselect`
 *   requires a string array, and `external` requires an acknowledgement (`true`).
 *
 * Building the answer from rendered controls (instead of a free-form JSON textarea) prevents
 * `FormInvalidAnswerError: Invalid option for form field: ...` for normal UI use.
 */

export type OpenCodeFormOption = {
  value: string;
  label?: string;
  description?: string;
};

export type OpenCodeFormCondition = {
  key: string;
  op?: "eq" | "neq";
  value: string | number | boolean;
};

export type OpenCodeFormField = {
  key: string;
  type?: string;
  title?: string;
  description?: string;
  required?: boolean;
  hidden?: boolean;
  options?: OpenCodeFormOption[];
  custom?: boolean;
  default?: unknown;
  placeholder?: string;
  format?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  when?: OpenCodeFormCondition[];
  url?: string;
};

export type FormDraft = Record<string, unknown>;
export type FormAnswerError = { key: string; message: string };

export const formCustomDraftKey = (key: string): string => `${key}:__custom__`;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function normalizeOption(raw: unknown): OpenCodeFormOption | undefined {
  if (typeof raw === "string") return { value: raw, label: raw };
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const value = typeof obj.value === "string" ? obj.value : typeof obj.value === "number" ? String(obj.value) : "";
  if (!value) return undefined;
  return {
    value,
    ...(typeof obj.label === "string" ? { label: obj.label } : {}),
    ...(typeof obj.description === "string" ? { description: obj.description } : {}),
  };
}

function normalizeConditions(raw: unknown): OpenCodeFormCondition[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const conditions: OpenCodeFormCondition[] = [];
  for (const item of raw) {
    const obj = asRecord(item);
    if (!obj || typeof obj.key !== "string") continue;
    if (typeof obj.value !== "string" && typeof obj.value !== "number" && typeof obj.value !== "boolean") continue;
    conditions.push({
      key: obj.key,
      value: obj.value,
      ...(obj.op === "neq" ? { op: "neq" as const } : {}),
    });
  }
  return conditions.length ? conditions : undefined;
}

/** Normalize `form.fields` from the OpenCode event into a safe typed array. */
export function parseFormFields(raw: unknown): OpenCodeFormField[] {
  if (!Array.isArray(raw)) return [];
  const fields: OpenCodeFormField[] = [];
  for (const item of raw) {
    const obj = asRecord(item);
    if (!obj || typeof obj.key !== "string" || !obj.key) continue;
    const options = Array.isArray(obj.options)
      ? obj.options.map(normalizeOption).filter((option): option is OpenCodeFormOption => Boolean(option))
      : undefined;
    fields.push({
      key: obj.key,
      ...(typeof obj.type === "string" ? { type: obj.type } : {}),
      ...(typeof obj.title === "string" ? { title: obj.title } : {}),
      ...(typeof obj.description === "string" ? { description: obj.description } : {}),
      ...(obj.required === true ? { required: true } : {}),
      ...(obj.hidden === true ? { hidden: true } : {}),
      ...(options?.length ? { options } : {}),
      ...(obj.custom === true ? { custom: true } : {}),
      ...("default" in obj ? { default: obj.default } : {}),
      ...(typeof obj.placeholder === "string" ? { placeholder: obj.placeholder } : {}),
      ...(typeof obj.format === "string" ? { format: obj.format } : {}),
      ...(typeof obj.minLength === "number" ? { minLength: obj.minLength } : {}),
      ...(typeof obj.maxLength === "number" ? { maxLength: obj.maxLength } : {}),
      ...(typeof obj.minimum === "number" ? { minimum: obj.minimum } : {}),
      ...(typeof obj.maximum === "number" ? { maximum: obj.maximum } : {}),
      ...(typeof obj.minItems === "number" ? { minItems: obj.minItems } : {}),
      ...(typeof obj.maxItems === "number" ? { maxItems: obj.maxItems } : {}),
      ...(normalizeConditions(obj.when) ? { when: normalizeConditions(obj.when) } : {}),
      ...(typeof obj.url === "string" ? { url: obj.url } : {}),
    });
  }
  return fields;
}

export function formFieldTitle(field: OpenCodeFormField): string {
  return field.title ?? field.key;
}

export function formOptionLabel(option: OpenCodeFormOption): string {
  return option.label ?? option.value;
}

function customText(field: OpenCodeFormField, draft: FormDraft): string {
  const value = draft[formCustomDraftKey(field.key)];
  return field.custom && typeof value === "string" ? value.trim() : "";
}

function rawFieldValue(field: OpenCodeFormField, draft: FormDraft): unknown {
  if (field.type === "multiselect") {
    const selected = Array.isArray(draft[field.key])
      ? (draft[field.key] as unknown[]).map(String)
      : Array.isArray(field.default) ? field.default.map(String) : [];
    const extra = customText(field, draft);
    return extra
      ? [...selected, ...extra.split(",").map((part) => part.trim()).filter(Boolean)]
      : selected;
  }
  if (field.custom) {
    const extra = customText(field, draft);
    if (extra) return extra;
  }
  if (draft[field.key] !== undefined) return draft[field.key];
  return field.default;
}

function normalizeFieldValue(field: OpenCodeFormField, raw: unknown): unknown {
  if (raw === undefined) return undefined;
  if (field.type === "number" || field.type === "integer") {
    if (typeof raw === "number") return raw;
    if (typeof raw === "string" && !raw.trim()) return undefined;
    return Number(raw);
  }
  if (field.type === "boolean") {
    if (typeof raw === "boolean") return raw;
    if (raw === "true") return true;
    if (raw === "false") return false;
    return raw;
  }
  if (field.type === "multiselect") {
    return Array.isArray(raw) ? raw.map(String) : [];
  }
  if (field.type === "external") return raw === true;
  if (typeof raw === "string") return raw;
  if (raw === undefined) return undefined;
  return String(raw);
}

function conditionMatches(condition: OpenCodeFormCondition, actual: unknown): boolean {
  const matched = Array.isArray(actual)
    ? actual.includes(String(condition.value))
    : actual === condition.value;
  return condition.op === "neq" ? !matched : matched;
}

/** Whether a conditional field is currently active for the draft. */
export function isFormFieldActive(field: OpenCodeFormField, fields: OpenCodeFormField[], draft: FormDraft): boolean {
  if (!field.when?.length) return true;
  return field.when.every((condition) => {
    const source = fields.find((item) => item.key === condition.key);
    if (!source) return false;
    return conditionMatches(condition, normalizeFieldValue(source, rawFieldValue(source, draft)));
  });
}

/**
 * Build the object the OpenCode form reply endpoint expects, validating field types/options
 * locally so an invalid choice is shown inline instead of becoming an HTTP 400.
 */
export function buildFormAnswer(fields: OpenCodeFormField[], draft: FormDraft): {
  answer: Record<string, unknown>;
  errors: FormAnswerError[];
} {
  const answer: Record<string, unknown> = {};
  const errors: FormAnswerError[] = [];

  for (const field of fields) {
    const active = !field.when?.length || field.when.every((condition) => {
      const actual = answer[condition.key];
      return conditionMatches(condition, actual ?? (condition.key in answer ? actual : undefined));
    });
    if (!active) continue;

    const raw = rawFieldValue(field, draft);
    const value = normalizeFieldValue(field, raw);
    const missing = value === undefined
      || (value === "" && field.type !== "external")
      || (field.type === "multiselect" && Array.isArray(value) && value.length === 0 && field.required);

    if (missing) {
      if (field.required && field.type !== "external") {
        errors.push({ key: field.key, message: `Required field: ${formFieldTitle(field)}` });
      }
      continue;
    }

    if (field.type === "external") {
      if (value !== true) {
        errors.push({ key: field.key, message: `Confirm completion: ${formFieldTitle(field)}` });
        continue;
      }
      answer[field.key] = true;
      continue;
    }

    if (field.type === "number" || field.type === "integer") {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        errors.push({ key: field.key, message: `Expected number: ${formFieldTitle(field)}` });
        continue;
      }
      if (field.type === "integer" && !Number.isInteger(value)) {
        errors.push({ key: field.key, message: `Expected integer: ${formFieldTitle(field)}` });
        continue;
      }
      if (field.minimum !== undefined && value < field.minimum) {
        errors.push({ key: field.key, message: `Minimum ${field.minimum}: ${formFieldTitle(field)}` });
        continue;
      }
      if (field.maximum !== undefined && value > field.maximum) {
        errors.push({ key: field.key, message: `Maximum ${field.maximum}: ${formFieldTitle(field)}` });
        continue;
      }
      answer[field.key] = value;
      continue;
    }

    if (field.type === "boolean") {
      if (typeof value !== "boolean") {
        errors.push({ key: field.key, message: `Expected yes/no: ${formFieldTitle(field)}` });
        continue;
      }
      answer[field.key] = value;
      continue;
    }

    if (field.type === "multiselect") {
      const selected = Array.isArray(value) ? value.map(String) : [];
      if (field.minItems !== undefined && selected.length < field.minItems) {
        errors.push({ key: field.key, message: `Select at least ${field.minItems}: ${formFieldTitle(field)}` });
        continue;
      }
      if (field.maxItems !== undefined && selected.length > field.maxItems) {
        errors.push({ key: field.key, message: `Select at most ${field.maxItems}: ${formFieldTitle(field)}` });
        continue;
      }
      if (!field.custom && field.options?.length && selected.some((item) => !field.options!.some((option) => option.value === item))) {
        errors.push({ key: field.key, message: `Select an available option: ${formFieldTitle(field)}` });
        continue;
      }
      answer[field.key] = selected;
      continue;
    }

    const text = String(value);
    if (field.minLength !== undefined && text.length < field.minLength) {
      errors.push({ key: field.key, message: `Too short (min ${field.minLength}): ${formFieldTitle(field)}` });
      continue;
    }
    if (field.maxLength !== undefined && text.length > field.maxLength) {
      errors.push({ key: field.key, message: `Too long (max ${field.maxLength}): ${formFieldTitle(field)}` });
      continue;
    }
    if (field.options?.length && !field.custom && !field.options.some((option) => option.value === text)) {
      errors.push({ key: field.key, message: `Select an available option: ${formFieldTitle(field)}` });
      continue;
    }
    answer[field.key] = text;
  }

  return { answer, errors };
}
