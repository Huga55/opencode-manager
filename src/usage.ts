import type { ChatV2TaskUsage, ChatV2Usage, ChatV2UsageSubagent } from "./types";

export const EMPTY_USAGE: ChatV2Usage = {
  input: 0,
  output: 0,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

export function emptyUsage(): ChatV2Usage {
  return { ...EMPTY_USAGE };
}

export function cloneUsage(usage: ChatV2Usage | undefined): ChatV2Usage {
  const source = usage ?? EMPTY_USAGE;
  return {
    input: source.input ?? 0,
    output: source.output ?? 0,
    reasoning: source.reasoning ?? 0,
    cacheRead: source.cacheRead ?? 0,
    cacheWrite: source.cacheWrite ?? 0,
    ...(source.cost !== undefined ? { cost: source.cost } : {}),
  };
}

/**
 * Normalize an OpenCode `TokenUsage.Info` (`{input, output, reasoning, cache:{read,write}}`)
 * plus an optional USD cost. Also accepts the normalized app shape so callers can round-trip
 * cached usage without a second parser.
 */
export function parseOpenCodeUsage(rawTokens: unknown, rawCost?: unknown): ChatV2Usage | undefined {
  const tokens = rawTokens && typeof rawTokens === "object" && !Array.isArray(rawTokens)
    ? rawTokens as Record<string, unknown>
    : undefined;
  const cost = typeof rawCost === "number" && Number.isFinite(rawCost) ? rawCost : undefined;
  if (!tokens && cost === undefined) return undefined;
  const cache = tokens?.cache && typeof tokens.cache === "object" && !Array.isArray(tokens.cache)
    ? tokens.cache as Record<string, unknown>
    : undefined;
  const number = (value: unknown): number => typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
  return {
    input: number(tokens?.input),
    output: number(tokens?.output),
    reasoning: number(tokens?.reasoning),
    cacheRead: number(tokens?.cacheRead ?? cache?.read),
    cacheWrite: number(tokens?.cacheWrite ?? cache?.write),
    ...(cost !== undefined ? { cost } : {}),
  };
}

export function addUsage(left: ChatV2Usage | undefined, right: ChatV2Usage | undefined): ChatV2Usage {
  const a = left ?? EMPTY_USAGE;
  const b = right ?? EMPTY_USAGE;
  const cost = (a.cost ?? 0) + (b.cost ?? 0);
  return {
    input: (a.input ?? 0) + (b.input ?? 0),
    output: (a.output ?? 0) + (b.output ?? 0),
    reasoning: (a.reasoning ?? 0) + (b.reasoning ?? 0),
    cacheRead: (a.cacheRead ?? 0) + (b.cacheRead ?? 0),
    cacheWrite: (a.cacheWrite ?? 0) + (b.cacheWrite ?? 0),
    ...(a.cost !== undefined || b.cost !== undefined ? { cost } : {}),
  };
}

export function sumUsage(items: Array<ChatV2Usage | undefined>): ChatV2Usage {
  return items.reduce<ChatV2Usage>((total, item) => addUsage(total, item), emptyUsage());
}

/** Component-wise max, used to reconcile a stale snapshot with newer live usage. */
export function maxUsage(after: ChatV2Usage, before: ChatV2Usage): ChatV2Usage {
  const cost = Math.max(after.cost ?? 0, before.cost ?? 0);
  return {
    input: Math.max(after.input ?? 0, before.input ?? 0),
    output: Math.max(after.output ?? 0, before.output ?? 0),
    reasoning: Math.max(after.reasoning ?? 0, before.reasoning ?? 0),
    cacheRead: Math.max(after.cacheRead ?? 0, before.cacheRead ?? 0),
    cacheWrite: Math.max(after.cacheWrite ?? 0, before.cacheWrite ?? 0),
    ...(after.cost !== undefined || before.cost !== undefined ? { cost } : {}),
  };
}

/** Non-negative cumulative delta (`after - before`), used for task baselines. */
export function subtractUsage(after: ChatV2Usage, before: ChatV2Usage): ChatV2Usage {
  const delta = (a: number | undefined, b: number | undefined) => Math.max(0, (a ?? 0) - (b ?? 0));
  return {
    input: delta(after.input, before.input),
    output: delta(after.output, before.output),
    reasoning: delta(after.reasoning, before.reasoning),
    cacheRead: delta(after.cacheRead, before.cacheRead),
    cacheWrite: delta(after.cacheWrite, before.cacheWrite),
    ...(after.cost !== undefined || before.cost !== undefined
      ? { cost: Math.max(0, (after.cost ?? 0) - (before.cost ?? 0)) }
      : {}),
  };
}

export function usageEqual(left: ChatV2Usage | undefined, right: ChatV2Usage | undefined): boolean {
  if (!left || !right) return left === right;
  return (left.input ?? 0) === (right.input ?? 0)
    && (left.output ?? 0) === (right.output ?? 0)
    && (left.reasoning ?? 0) === (right.reasoning ?? 0)
    && (left.cacheRead ?? 0) === (right.cacheRead ?? 0)
    && (left.cacheWrite ?? 0) === (right.cacheWrite ?? 0)
    && Math.abs((left.cost ?? 0) - (right.cost ?? 0)) < 1e-12;
}

export function usageTotalTokens(usage: ChatV2Usage | undefined): number {
  if (!usage) return 0;
  return (usage.input ?? 0) + (usage.output ?? 0) + (usage.reasoning ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
}

export function hasUsage(usage: ChatV2Usage | undefined): boolean {
  return Boolean(usage && (usageTotalTokens(usage) > 0 || (usage.cost ?? 0) > 0));
}

export function formatTokenCount(tokens: number): string {
  const value = Math.max(0, Math.round(tokens));
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 2).replace(/\.0+$|(\.\d*[1-9])0+$/, "$1")}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1).replace(/\.0$/, "")}k`;
  return String(value);
}

export function formatUsageCost(cost: number | undefined): string | undefined {
  if (cost === undefined || !Number.isFinite(cost)) return undefined;
  if (cost === 0) return "$0";
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  return `$${cost.toFixed(2)}`;
}

export function formatUsageSummary(usage: ChatV2Usage | undefined, tokensLabel?: (tokens: string) => string): string | undefined {
  if (!hasUsage(usage)) return undefined;
  const tokens = formatTokenCount(usageTotalTokens(usage));
  const cost = formatUsageCost(usage?.cost);
  const tokenText = tokensLabel ? tokensLabel(tokens) : `${tokens} tokens`;
  return cost ? `${tokenText} · ${cost}` : tokenText;
}

/** Compact input/output/reasoning/cache breakdown; only non-zero groups are shown. */
export function formatUsageBreakdown(usage: ChatV2Usage | undefined, labels?: {
  input?: string;
  output?: string;
  reasoning?: string;
  cache?: string;
}): string {
  if (!usage) return "";
  const parts: string[] = [];
  if ((usage.input ?? 0) > 0) parts.push(`${labels?.input ?? "in"} ${formatTokenCount(usage.input)}`);
  if ((usage.output ?? 0) > 0) parts.push(`${labels?.output ?? "out"} ${formatTokenCount(usage.output)}`);
  if ((usage.reasoning ?? 0) > 0) parts.push(`${labels?.reasoning ?? "reasoning"} ${formatTokenCount(usage.reasoning)}`);
  const cache = (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
  if (cache > 0) parts.push(`${labels?.cache ?? "cache"} ${formatTokenCount(cache)}`);
  return parts.join(" · ");
}

export function taskUsageSubagentLabel(subagent: ChatV2UsageSubagent): string {
  return subagent.agent?.trim() || subagent.title?.trim() || subagent.description?.trim() || subagent.sessionId;
}

export function mergeTaskUsageLists(current: ChatV2TaskUsage[] | undefined, incoming: ChatV2TaskUsage[] | undefined): ChatV2TaskUsage[] | undefined {
  if (!incoming) return current;
  if (!current?.length) return incoming;
  const byId = new Map<string, ChatV2TaskUsage>();
  for (const task of current) byId.set(task.id, task);
  for (const task of incoming) {
    const existing = byId.get(task.id);
    if (!existing || usageTotalTokens(task.total) >= usageTotalTokens(existing.total)) byId.set(task.id, task);
  }
  return [...byId.values()].sort((left, right) => (left.startedAt ?? 0) - (right.startedAt ?? 0) || left.id.localeCompare(right.id));
}
