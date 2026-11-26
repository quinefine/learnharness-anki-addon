# Anki Export for LearnHarness

A Community plugin for LearnHarness `0.7.0+` (Plugin API v1) that exports lesson questions, practice problems, and knowledge graph nodes to desktop Anki via AnkiConnect.

## Features

- **In-session panel & shortcuts**: Click **Anki** in any teaching or practice session top bar (or press `Ctrl/Cmd+Shift+A`) to save the current question/problem, pick individual items, filter by outcome, or export the whole session. Use `Ctrl/Cmd+Alt+A` to quick-save the active or latest item immediately.
- **Quick export from the Node Picker**: Open **Anki Export** from the sidebar or the Knowledge Graph toolbar and use LearnHarness's native **Pick nodes** selector to export matching session questions, practice problems, or direct Graph Proposition cards.
- **Configurable auto-save**: Independently toggle auto-save for newly answered correct quizzes / solved practice problems, incorrect / surrendered outcomes, and free-recall explain/recall questions. Old session history is never auto-exported. Failed auto-saves (if Anki was closed) queue for one-click retry.
- **Set what gets sent**: In **Settings -> Anki Export**, choose AnkiConnect URL, root deck, deck grouping (`By session`, `Flat`, or `By type`), item types (quizzes, explain/recall, practice problems), interactive distractor generation, explanations/solutions, question context, and tags.
- **Rich interactive Anki cards (`lh-mc-v5`)**: Preserves authored multiple-choice options, generates up to 4 distractors from same-session answers for concise free-form cards, renders Markdown + GFM tables + KaTeX math (with bundled WOFF2 fonts) + Shiki syntax-highlighted code blocks, and deduplicates/updates notes in place by `SourceId`.

## Requirements

1. Desktop Anki running with the [AnkiConnect](https://ankiweb.net/shared/info/2055492159) add-on enabled (`http://127.0.0.1:8765`).
2. LearnHarness `0.7.0` or newer.

## Quick Install (LearnHarness Community Plugin)

1. Open **Settings -> Community plugins** in LearnHarness and copy the **Plugins directory** path.
2. Clone this repository into `<plugins-directory>/anki-export` (the folder name must match `id` in `manifest.json`) and build it:

```sh
git clone https://github.com/quinefine/learnharness-anki-addon.git "<plugins-directory>/anki-export"
cd "<plugins-directory>/anki-export"
npm ci
npm run build
```

3. Return to **Settings -> Community plugins**, click **Refresh**, and enable **Anki Export**.

## Develop Outside the Plugins Directory

```sh
npm install
npm run typecheck
npm test
npm run build
npm run install:local -- "<plugins-directory>"
```

Restart LearnHarness after updating an already-loaded plugin.

## License

AGPL-3.0-only.
