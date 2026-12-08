На втором скриншоте указаны следующие данные:

**Основная информация:**

- **MODE:** SBX
- **MODELS:** 471
- **HOST OPENCODE:** 1.19.6
- **SANDBOX OPENCODE:** opencode v2.4.5
- **SERVER CREDENTIALS:** none
- **HOST CREDENTIALS:** none
- **GIT BASH ENV:** none
- **SANDBOX CREDENTIALS:** none
- **SANDBOX ENV:** `ANTHROPIC_API_KEY, GITHUB_TOKEN, GOOGLE_...` (остальная часть обрезана).

**Ошибка в красном блоке:**

```
host: opencode export <sessionID|> export session data as JSON
Positionals: sessionID session id to export [string]
Options: -h, --help show help [boolean] -v, --version show version number [boolean] --print-logs print logs [boolean] --print-logs
```

**Количество моделей по провайдерам:**

- openrouter — 337
- openai — 73
- google — 18
- anthropic — 17
- opencode — 12
- groq — 7
- xai — 7

**Команды авторизации:**

1. `opencode auth login`
2. `sbx exec -it opencode-manager-modera-standalone-7e3936c7 opencode auth login`
3. `printf '%s' "$OPENCODE_API_KEY" | sbx secret set-custom --host opencode.ai --env OPENCODE_API_KEY --value-stdin`
4. `printf '%s' "$OPENCODE_API_KEY" | sbx secret set-custom --sandbox opencode-manager-modera-standalone-7e3936c7 --host ...` (команда обрезана справа).

**Пояснение:**

`OPENCODE_API_KEY enables OpenCode Zen models. Subscription models from the account (OpenCode Go) come through the stored login, which the app imports into SBX automatically.`

**Кнопки внизу:**

- Refresh
- Restart server

Версия 1? а нельзя на вторую перенести, если это конечно как-то поможет авторизации. Или предложи, что делать тогда мне.
