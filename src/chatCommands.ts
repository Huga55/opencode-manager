import type { Language } from "./i18n";

export type ChatCommandDef = {
  name: string;
  aliases?: string[];
  titleEn: string;
  titleRu: string;
  descriptionEn: string;
  descriptionRu: string;
  argumentHint?: string;
  argumentMode?: "required" | "optional";
};

/** Slash commands available in the desktop/mobile composer. */
export const CHAT_COMMANDS: ChatCommandDef[] = [
  {
    name: "help",
    aliases: ["?"],
    titleEn: "Help",
    titleRu: "Справка",
    descriptionEn: "List available slash commands",
    descriptionRu: "Показать доступные слеш-команды",
  },
  {
    name: "new",
    aliases: ["clear"],
    titleEn: "New chat",
    titleRu: "Новый чат",
    descriptionEn: "Start a new session with the selected agent",
    descriptionRu: "Начать новую сессию выбранного агента",
    argumentHint: "[title]",
    argumentMode: "optional",
  },
  {
    name: "status",
    titleEn: "Status",
    titleRu: "Статус",
    descriptionEn: "Show backend, model, status, context, usage and turn time",
    descriptionRu: "Показать агента, модель, статус, контекст, расход и время хода",
  },
  {
    name: "usage",
    titleEn: "Usage",
    titleRu: "Расход",
    descriptionEn: "Show session usage and per-task breakdown",
    descriptionRu: "Показать расход сессии и разбивку по задачам",
  },
  {
    name: "compact",
    titleEn: "Compact",
    titleRu: "Сжать",
    descriptionEn: "Summarize the conversation to free context",
    descriptionRu: "Сжать историю в summary, чтобы освободить контекст",
  },
  {
    name: "model",
    aliases: ["models"],
    titleEn: "Model",
    titleRu: "Модель",
    descriptionEn: "Choose the model for this agent",
    descriptionRu: "Выбрать модель для текущего агента",
  },
  {
    name: "permissions",
    titleEn: "Permissions",
    titleRu: "Разрешения",
    descriptionEn: "Show how approvals and sandbox are configured",
    descriptionRu: "Показать, как настроены подтверждения и песочница",
  },
  {
    name: "diff",
    titleEn: "Diff",
    titleRu: "Дифф",
    descriptionEn: "Show git status and diff of the working tree",
    descriptionRu: "Показать git status и diff рабочей папки",
  },
  {
    name: "review",
    titleEn: "Review changes",
    titleRu: "Ревью изменений",
    descriptionEn: "Ask the agent to review current changes",
    descriptionRu: "Попросить агента проверить текущие изменения",
    argumentHint: "[instructions]",
    argumentMode: "optional",
  },
  {
    name: "init",
    titleEn: "Init AGENTS.md",
    titleRu: "Создать AGENTS.md",
    descriptionEn: "Ask the agent to create or update AGENTS.md",
    descriptionRu: "Попросить агента создать или обновить AGENTS.md",
  },
  {
    name: "plan",
    titleEn: "Plan",
    titleRu: "План",
    descriptionEn: "Ask for a plan before implementation",
    descriptionRu: "Попросить сначала составить план реализации",
    argumentHint: "<task>",
    argumentMode: "required",
  },
  {
    name: "side",
    aliases: ["btw"],
    titleEn: "Side question",
    titleRu: "Побочный вопрос",
    descriptionEn: "Ask a quick question without changing project files",
    descriptionRu: "Задать короткий вопрос без изменения файлов проекта",
    argumentHint: "<question>",
    argumentMode: "required",
  },
  {
    name: "rename",
    titleEn: "Rename",
    titleRu: "Переименовать",
    descriptionEn: "Rename the current session",
    descriptionRu: "Переименовать текущую сессию",
    argumentHint: "<title>",
    argumentMode: "required",
  },
  {
    name: "pwd",
    aliases: ["cwd"],
    titleEn: "Working directory",
    titleRu: "Рабочая папка",
    descriptionEn: "Show the project directory",
    descriptionRu: "Показать папку проекта",
  },
  {
    name: "subagents",
    aliases: ["agents"],
    titleEn: "Subagents",
    titleRu: "Субагенты",
    descriptionEn: "Show subagents in this session",
    descriptionRu: "Показать субагентов этой сессии",
  },
  {
    name: "copy",
    titleEn: "Copy answer",
    titleRu: "Копировать ответ",
    descriptionEn: "Copy the last assistant answer",
    descriptionRu: "Скопировать последний ответ агента",
  },
  {
    name: "mcp",
    titleEn: "MCP",
    titleRu: "MCP",
    descriptionEn: "Show where MCP servers are configured",
    descriptionRu: "Показать, где настроены MCP-серверы",
  },
  {
    name: "connect",
    titleEn: "Connection info",
    titleRu: "Подключение",
    descriptionEn: "Show agent connection, model catalog and credentials",
    descriptionRu: "Показать подключение агента, каталог моделей и креды",
  },
  {
    name: "resume",
    titleEn: "Resume session",
    titleRu: "Другая сессия",
    descriptionEn: "Switch to another session from the list",
    descriptionRu: "Перейти в другую сессию из списка",
  },
];

export function commandTitle(command: ChatCommandDef, language: Language): string {
  return language === "ru" ? command.titleRu : command.titleEn;
}

export function commandDescription(command: ChatCommandDef, language: Language): string {
  return language === "ru" ? command.descriptionRu : command.descriptionEn;
}

export function resolveSlashCommand(name: string): ChatCommandDef | undefined {
  const normalized = name.toLowerCase();
  return CHAT_COMMANDS.find((command) => command.name === normalized || command.aliases?.includes(normalized));
}

export function parseSlashCommand(input: string): { command: ChatCommandDef; args: string; raw: string; typedName: string } | null {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/")) return null;
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  const typedName = match[1] ?? "";
  const command = resolveSlashCommand(typedName);
  if (!command) return null;
  return { command, args: (match[2] ?? "").trim(), raw: trimmed, typedName };
}

/** Commands offered while the user is still typing the command name (no argument text yet). */
export function slashCommandSuggestions(input: string): ChatCommandDef[] {
  const value = input.trimStart();
  if (!value.startsWith("/")) return [];
  const rest = value.slice(1);
  if (/\s/.test(rest)) return [];
  const query = rest.toLowerCase();
  if (!query) return CHAT_COMMANDS;
  const matches = CHAT_COMMANDS.filter((command) =>
    command.name.startsWith(query)
    || command.aliases?.some((alias) => alias.startsWith(query)));
  // Exact command first, then prefix matches in registry order.
  return matches.sort((left, right) => {
    const leftExact = left.name === query || Boolean(left.aliases?.includes(query));
    const rightExact = right.name === query || Boolean(right.aliases?.includes(query));
    return Number(rightExact) - Number(leftExact);
  });
}
