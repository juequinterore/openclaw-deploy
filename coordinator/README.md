# `coordinator/` — optional coordinator persona assets

Tracked home for the coordinator's **optional** persona assets. The sync copies
what it needs from here into the gateway's workspace
(`.openclaw-data/workspace/`, which is git-ignored and rebuildable — that is
why these live here instead).

Nothing in this directory is required. With it empty, the coordinator gets the
built-in default persona from `coordinator.soul` / `coordinator.identity`
defaults in `agents.manifest.json5` (see spec/AGENTS-PLUGINS.md §8).

## What can go here

| Path | Referenced by | Notes |
|---|---|---|
| `SOUL.md` | `coordinator.soul.file` | Prose escape hatch. Wins over the structured `coordinator.soul` fields (and warns if both are set). Copied verbatim with a GENERATED banner prepended. |
| `avatars/<file>.png` | `coordinator.identity.avatar` | Copied into the workspace, then referenced workspace-relative. Local files are capped at **2 MB** upstream; `http(s)` URLs and `data:` URIs bypass the copy and the cap. |

## Why a prose file instead of a manifest string

A soul is multi-paragraph prose. Inlining it in JSON5 means `\n` escaping, no
syntax highlighting, and unreadable diffs for a one-sentence tweak. Structured
`coordinator.soul` fields cover the declarative parts; this file covers real
prose while staying manifest-declared and version-controlled.

## Do not put persona files in the workspace by hand

`.openclaw-data/workspace/{AGENTS,SOUL,IDENTITY}.md` are **sync-owned and
overwritten** on every `./setup.sh --sync-agents`. Hand edits there are lost on
the next sync and on any volume rebuild. Edit the manifest (or this directory)
instead.
