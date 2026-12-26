# windline-search-tavily

Windline plugin that provides `tools@1` for Tavily. `web_search`, `web_fetch` and `web_crawl` are deferred by default. Windline Agent can discover them with `tool_search` and call them by provider and tool name.

## Install

Run from this checkout with Windline Core in the adjacent `core` directory.

```sh
bun ../core/bin/windline.ts plugin install --local "$PWD" --copy
bun ../core/bin/windline.ts config validate
```

Set `TAVILY_API_KEY` in the Core service environment, configure `apiKeySecret` in `config.toml`, or use **Set API key** in the config UI when a writable `secret@1` provider is available. The action sends the key to that provider as a write-only value. The plugin never writes the key to `config.toml`, its own data directory, tool results, or descriptions. A saved plugin key takes priority over `apiKeySecret`, then `apiKeyEnv`. **Clear saved API key** removes the plugin-managed secret and returns to the configured fallback.

`apiKeySecret` accepts `secret:<id>` or `secret:<id>:<provider>`. Use the provider suffix when more than one `secret@1` provider is active. The plugin needs read access to the referenced secret.

## Interactive setup

Run `windline plugin search-tavily setup` in a terminal. Choose a credential source, set the default search mode and result count, then review and confirm the changes. Use `windline plugin search-tavily setup --help` for help.

Set `TAVILY_API_KEY` in the Windline service environment and restart the service, or choose an existing `secret@1` reference. Only the variable name or the reference is stored in `config.toml`. Updating file-only settings from setup requires a Core version with CLI setup support. On older Core, use the operator settings below.

When Windline Local Secrets is the sole active secret provider and is writable, setup can also save or replace the key through the masked **Set API key** action. Use the config UI for other secret provider configurations. To switch a saved key to an environment variable or secret reference, clear the saved key in the config UI. Restart Windline after changing the fallback configuration. Storage protection depends on the active Local Secrets backend. The default is plaintext SQLite. Run `windline plugin localsecret status` to check.

## Permissions

Manifest permissions are requests and must be granted by the Core operator. The plugin uses these nodes to manage a credential in its own secret namespace:

```text
secret.plugin.windline-search-tavily.read
secret.plugin.windline-search-tavily.list
secret.plugin.windline-search-tavily.write
secret.plugin.windline-search-tavily.delete
```

Users opening or editing the plugin config need `config.plugins.windline-search-tavily.read` and `config.plugins.windline-search-tavily.write`. Users invoking credential actions also need `config.plugins.windline-search-tavily.action.set-api-key` or `config.plugins.windline-search-tavily.action.clear-api-key`.

## Tools

Use this input to call a specific provider through Agent's `tool_call`.

```json
{"name":"windline-search-tavily/web_search","arguments":{"query":"Bun release notes","numResults":3,"includeDomains":["bun.sh"]}}
```

- `web_search` requires `query`. Optional fields include `numResults` (1 to 20), `includeDomains`, `excludeDomains`, `recency` (`day`, `week`, `month`, `year`) and `maxCharacters` per result. Select `topic` from `general`, `news` or `finance`. Use `contents` of `highlights` (default) or `text` to request cleaned page text.
- `web_fetch` accepts `urls`, an array of 1 to 10 HTTP(S) URLs, plus optional `maxCharacters` per page. Results are numbered with their source URLs. Failed pages are listed separately.
- `web_crawl` takes a site `url`, optional page `limit` (1 to 10, default 5), `instructions` and `maxCharacters` per page. [Tavily Crawl](https://docs.tavily.com/documentation/api-reference/endpoint/crawl) follows internal links up to two levels deep.

Tool arguments go to Tavily. Calls may consume credits, including calls interrupted after dispatch. Agent's usual approvals apply. The plugin keeps active calls and the 64 most recent finished calls in memory. Only the calling plugin or a principal with the corresponding `tools.runs.read` or `tools.runs.manage` permission can inspect or cancel them.

## Configuration

The config UI exposes the search defaults, domain filters, crawling controls and timeouts. Saving those fields applies them to new operations immediately. `baseUrl`, `apiKeyEnv` and `apiKeySecret` are operator-managed file settings and require a restart when changed. Use a trusted API base URL because it receives the key.

```toml
[windline-search-tavily]
apiKeyEnv = "TAVILY_API_KEY"
baseUrl = "https://api.tavily.com"
# apiKeySecret = "secret:<id>:<provider>"
mode = "basic"
numResults = 8
includeDomains = []
excludeDomains = []
crawlEnabled = true
defaultCrawlPages = 5
maxCrawlPages = 10
maxCharacters = 2000
timeoutMs = 30000
extendedTimeoutMs = 120000
```

Supported search modes are `basic`, `advanced`, `fast` and `ultra-fast`. Character limits range from 100 to 50,000. Page text and synthesized answers default to four times the excerpt size, capped at 50,000.

Each domain list accepts up to 100 unique hostnames such as `docs.example.org`. If a call supplies either domain filter, its filters replace both defaults for that call. These settings do not restrict access to sites.

Turn off `crawlEnabled` to hide `web_crawl` and reject new calls immediately. Calls already running continue. Omitting a crawl `limit` uses the lower of `defaultCrawlPages` and `maxCrawlPages`. Explicit counts above the configured maximum are rejected before contacting the API. Changes to crawl availability and page limits emit `tools@1:ToolsChanged`.

## Development

Run `bun install --ignore-scripts`, `bun run typecheck` and `bun test`. Tests use local responses and a temporary Windline home. The provider adapter and mapping tests were adapted from `valet-search-tavily` under AGPL-3.0.
