<div align="center">
  <h1>NexusCode</h1>
  <p>Self-hosted code search, navigation and AI Q&amp;A across all of your repositories.</p>
</div>

NexusCode is a self-hosted tool that helps you understand your codebase. It is
based on [Sourcebot](https://github.com/sourcebot-dev/sourcebot) (v4) and
replaces its Ask feature with Deep Search.

## Features

- **Code search** – fast regex and symbol search across all repos and branches
  on any code host, with repo/language filters and boolean logic.
- **File explorer** – browse every file with syntax highlighting, a file tree,
  blame, history and diffs.
- **Code navigation** – go to definition and find references across repos
  (enterprise feature inherited from Sourcebot, see `ee/LICENSE`).
- **Deep Search** – ask complex questions about your code in natural language.
  An agent plans, searches across repositories, reads files and git history in
  the background, and answers with citations to the code it read. It includes:
  - follow-up questions, progress you can leave and come back to, and a list of
    every search run and file read
  - a code-finder sub-agent and a sandbox for bulk analysis with CSV/JSON/SVG
    exports
  - guidance (like `AGENTS.md`) at global, workspace and personal level, and
    skills invoked with `/name` or automatically
  - permissions, quotas, usage analytics and estimated cost in
    **Settings → Deep Search**
  - any branch, tag or commit: name it in the question. Branches and tags
    listed in `revisions` in `config.json` are searched through the index; the
    others are searched live with git (slower, limited by
    `UNINDEXED_SEARCH_MAX_REPOS`, `UNINDEXED_SEARCH_REPO_TIMEOUT_MS` and
    `UNINDEXED_SEARCH_CONCURRENCY`). Answers cite files as
    `@file:{repo@branch::path}`, and `list_branches` finds the branches and
    tags containing a commit
  - a REST API (`/api/v1/deepsearch`), MCP tools (`/api/mcp/deepsearch`) and
    an optional Slack bot
  - language models configured from **Settings → Models**, without editing
    `config.json`, and tools from remote MCP servers (`mcpServers` in
    `config.json`)
- **Accounts** – change your password in **Settings → Account**; owners can
  reset a member's password from **Settings → Members**.

## Releases and upgrading

Docker images are published on
[GitHub Releases](https://github.com/Tobuv/sourcebot/releases). Release notes
and upgrade instructions (in Chinese), including upgrading from 1.2.2, 1.4.0,
1.5.0, 1.6.0 or 1.6.1 to 1.6.2, are in [`NEXUSCODE_CHANGELOG.md`](./NEXUSCODE_CHANGELOG.md).
[`CHANGELOG.md`](./CHANGELOG.md) is the upstream Sourcebot changelog.

**Back up the database and `config.json` before upgrading**: 1.3.0, 1.4.0 and
1.5.0 change the database schema, and the migrations cannot be undone without
the backup. Older versions also reject config keys added later, so a rollback
needs the old `config.json` too. 1.6.0 and 1.6.2 do not change the
schema, and 1.6.1 only adds a table that older versions ignore: rolling back
from 1.6.2 to 1.6.1, 1.6.0 or 1.5.0 only needs the older image.

## Running locally

See [`CONTRIBUTING.md`](./CONTRIBUTING.md) for the toolchain (Node.js, Go,
universal-ctags, Docker) and the development setup. In short:

```sh
make                                            # build zoekt, install dependencies
docker compose -f docker-compose-dev.yml up -d  # Postgres + Redis
yarn dev:prisma:migrate:dev                     # set up the database
yarn dev                                        # web on http://localhost:3000
```

Repositories to index and language models are configured in `config.json`
(language models can also be added in the settings UI). Configuration options
are documented in the upstream docs:

- [Config file](https://docs.sourcebot.dev/docs/configuration/config-file)
- [Language model providers](https://docs.sourcebot.dev/docs/configuration/language-model-providers)
- [Environment variables](https://docs.sourcebot.dev/docs/configuration/environment-variables)

Internal identifiers are unchanged from upstream: packages are named
`@sourcebot/*`, environment variables use the `SOURCEBOT_` prefix and API keys
are sent in the `X-Sourcebot-Api-Key` header.

## Telemetry

Telemetry is **disabled by default**. Set `SOURCEBOT_TELEMETRY_DISABLED=false`
to opt in to the anonymous usage events inherited from upstream.

## License

NexusCode is a modified version of Sourcebot, Copyright (c) Taqla Inc.
Code outside `ee/` is available under the Functional Source License 1.1
(ALv2 future license) in [`LICENSE.md`](./LICENSE.md); code in `ee/` is
covered by [`ee/LICENSE`](./ee/LICENSE).
