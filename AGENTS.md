## Repository Purpose

* This repository publishes the public `codex-home-config` snapshot.
* The repository root `AGENTS.md` is a repo-specific Codex instruction file.
* The files that should be installed into `$HOME/.codex` are tracked under `managed/`.

## Preferred Workflow

* When the user wants a copy-paste command to share with other people, prefer the public one-liners from `README.md` instead of local repo commands.
* Prefer the public installer one-liner when the user wants to update the default `$HOME\.codex`.
* When the user asks to sync the current local Codex configuration to GitHub, prefer:
  `.\sync-codex-home-config-repo.ps1`
* That script treats `$HOME\.codex` as the source of truth, defaults `RepoPath` to the current repository root, relaunches itself in `pwsh` 7+ if needed, checks that the repo is clean, runs `git pull --rebase origin main`, relaunches from the repository copy if that pull updates local `HEAD`, and copies the selected managed components, including `models.local.json` as the optional `ModelsLocalFile` snapshot, into `managed/`. It prompts separately before creating the local commit, pushing `main`, and publishing the same commit to `release`.
* When the user asks to install the current local repository branch into a Codex home, prefer:
  `pwsh -NoProfile -File .\install-codex-home-config.ps1`
* For a custom target directory, use:
  `pwsh -NoProfile -File .\install-codex-home-config.ps1 -TargetCodexPath '<path>'`
* For a local repository dry run, use:
  `pwsh -NoProfile -File .\install-codex-home-config.ps1 -DryRun`
* The installer defaults to full installation. Use `-Slim` for a slim installation or `-Interactive` to choose between full and slim. These switches are mutually exclusive.
* `-DryRun` only reads the managed snapshot and target configuration, skips the local repository `git pull`, creates no backup, makes no target changes, and outputs the actual installation-result diff.
* When performing an installation from this repository, the installer requires a clean worktree, pulls the current branch from `origin` with rebase, relaunches the updated installer when `HEAD` changes, and stops before installation if the pull fails or conflicts.
* Run the installer in `pwsh` 7+.
* The public online installer installs published content from the `release` branch only. A local repository checkout installs its pulled current branch, including unpublished content when the current branch is not `release`.

## Safety Rules

* Do not use any retired `Gist` workflow.
* Do not treat the repository root `AGENTS.md` as the file to install into `.codex`.
* Installable content lives under `managed/config.toml`, `managed/config-thread-memory.toml`, `managed/config-multi-agent.toml`, `managed/models.local.json`, `managed/AGENTS.md`, `managed/AGENTS-multi-agent.md`, `managed/agents/`, and `managed/skills/jiangxiaoxu/` when present.
* Backups created by `install-codex-home-config.ps1` are stored under `<TargetCodexPath>\sync_codex-home-config_backup\`.
* Full installation replaces `agents/`. Slim installation removes the entire target `agents/` directory after backup and requires no agent snapshot.
* The sync script is also allowed to assume `pwsh` 7+ after its bootstrap re-launch check.
* `models.local.json` is an optional snapshot file and is independent of `config.toml`; sync and installation copy it unchanged without CRLF processing.
* Sync only the `## Agent 协作` scheduling section and its subsections to `managed/AGENTS-multi-agent.md`. Keep the rest in `managed/AGENTS.md`.
* Keep the explicit `[features.multi_agent_v2]` table in `managed/config-multi-agent.toml`. Both multi-agent fragments are required. Sync preserves each fragment when the source lacks its section or explicit table. Install both by default. Slim installation removes both overrides and `model_catalog_json`, backs up and deletes the target `models.local.json` regardless of snapshot availability, and leaves other files referenced by the setting intact.
* All three TOML snapshot files are required. `managed/config.toml` contains the base configuration; `managed/config-thread-memory.toml` contains only an explicit `[features.token_budget]` table and its descendants, or is empty. Publish-sync excludes that path from the base and updates the fragment only if the source plugin `plugins."thread-memory@jxx-codex-plugins".enabled` is boolean `true` and the source uses an explicit `[features.token_budget]` table; otherwise it preserves the fragment unchanged. If the base and local config both define `features`, keep an empty `features` table when filtering removes all its fields.
* At installation, merge the thread-memory fragment at the TOML object level only when `plugins."thread-memory@jxx-codex-plugins".enabled` in the original target is boolean `true`; otherwise, or if the fragment is empty, remove the entire `features.token_budget` from the target. Replace legacy dotted key, inline table, or other non-explicit definitions with the explicit `[features.token_budget]` table when eligible, or remove them when ineligible. When the base has no `features` table, preserve other target feature fields. The installation writes a single target `config.toml` using a syntax-preserving merge. Unmanaged and unchanged top-level entries/table blocks retain their original quotes, comments, layout, and line endings. `node_repl` is not synchronized and retains its target-file source text.
* Install-generated managed update fragments follow the combined snapshot order, with `multi_agent_v2` first among feature subtables and `token_budget` last. Dotted keys may require generated fields to use the original assignment scope to avoid table redefinition. Publish-sync preserves existing managed key order recursively in each snapshot file and appends eligible new keys in local order; values and array element order follow local configuration. Top-level and MCP-child allowlists still apply. Unmanaged target top-level entries/table blocks retain their original relative positions.
* A missing source `models.local.json` skips sync and preserves the managed snapshot; in default mode a missing managed snapshot skips installation and preserves the target file.
* Each installer update backs up existing installable content before overwriting it; in default mode `models.local.json` is included only when both the managed snapshot and target file exist.
* After an installer update, only the latest 5 backup versions should remain under the backup root; older versions should be moved to the Recycle Bin when possible.
* Unless the user explicitly asks for a repo-only edit, avoid manually editing the repository snapshot and pushing it directly. Prefer updating `$HOME\.codex` first, then run the sync script.
* If the repository already has uncommitted changes before syncing, stop and explain the conflict instead of overwriting it.
