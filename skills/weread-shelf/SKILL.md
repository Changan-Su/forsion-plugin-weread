---
name: weread-shelf
description: Look things up in the user's WeRead (微信读书, WeChat Reading) bookshelf in Forsion - which books they are reading, have finished or left half-read, their highlights (划线) and thoughts (想法), across all books or for one book. Use it whenever the user asks what they highlighted or thought while reading, wants highlights on a topic gathered from their books, wants reading notes made from a book they read in WeRead, or asks about their reading progress, even if they do not mention WeRead.
version: 0.1.0
author: Forsion
category: Forsion
---

# WeRead bookshelf (read-only)

The WeRead plugin syncs the user's books, highlights and thoughts into one database file in their notes vault. It is too large for `read_file`, so query it with the script in this skill. It runs on Node.js, which ships with the Forsion desktop app and is on `PATH` as `node`.

## Rules

- **Never change the bookshelf `.db`**, by script, by an editing tool or by any other means, even when asked to tidy it. The plugin compares it with its own sync record, so an edit can lose or duplicate highlights. If the user wants something changed there, tell them to edit it in Forsion.
- **Do not call the WeRead API and do not look for or ask for the API key.** If the data looks old, ask the user to press "Sync now" (立即同步) in Settings → Plugin settings → WeRead.
- The data is only as new as the last sync. Say so when recency matters. `fileModified` is when the file last changed, which can also be the user's own edit; it is not the sync time.
- Only books the user highlighted or commented on get onto the shelf. A missing book does not mean the user has not read it.

## Running it

`run_bash`, with the folder shown as "Skill folder" when this skill was loaded and the notes vault path from your environment section:

```
node '<skill folder>/scripts/shelf.mjs' books --vault '<vault>'
```

Copy both paths exactly. On macOS and Linux put every path, title and search word in **single quotes**, so that `$` and backticks in them stay plain text; on Windows use double quotes.

The script finds the bookshelf itself, wherever it is in the vault and whatever it is called. If you do not know the vault path, ask the user; do not guess one.

| Command | Use |
|---|---|
| `books` | List books. Filters: `--status finished\|reading`, `--min-progress` / `--max-progress` (0-100), `--min-minutes` / `--max-minutes` (reading time), `--finished-since` / `--finished-until` (YYYY-MM-DD). `--sort finished\|progress\|minutes\|highlights`, highest or latest first. |
| `search <words…>` | Search highlights and thoughts in every book. Matches **any** of the words; `--all` requires all of them in one item. `--kind highlight\|thought\|note\|any`, `--book "<title or id>"`. |
| `book "<title or id>"` | Everything from one book in page order. Same `--kind`. |

All commands take `--limit` and `--offset`.

- Search matches exact text, not meaning. For a topic, pass several words the author might have used, in the language of the books (for loneliness: `孤独 寂寞 独处 一个人`), then drop the results that are off topic.
- Finished recently: `books --status finished --sort finished`. Left half-read: `books --status reading --min-progress 10 --max-progress 90 --sort progress`. There is no "last opened" date, so do not claim when a half-read book was last touched.

## Reading the output

- `kind`: `highlight` is the book's own words, `thought` is the user's comment made in WeRead (`passage` is the text it is about; under the chapter 点评 / Review it is their review of the whole book), `note` is what the user typed in the book page in Forsion. Never present one as another: do not quote a thought as the author's words, or a highlight as the user's opinion.
- `remaining` above 0 or a `truncated` field means the answer is **incomplete**. Run it again with the given `--offset` until it is 0, or tell the user how much you left out.
- `excerptOf` means the text was shortened; `book` gives it in full. `part` or `passagePart` such as `"1/3"` means a long text continues in the next result.
- `leftOutBecauseUnknown` counts books that a filter dropped because that value is blank, for example a finished book with no finish date. Mention them. `emptyPages` and `warning` point to data that is missing or may be out of date: pass them on.
- `"ok": false` with exit code 1 means **the shelf could not be read**. Tell the user what `error` says (`VAULT_NOT_FOUND`, `SHELF_NOT_FOUND`, `FILE_UNREADABLE`, `FILE_CORRUPT` …). Never report it as "you have no books" or "no matching highlights". Only `"ok": true` with `total: 0` means nothing matched.
- `SEVERAL_SHELVES` or `SEVERAL_BOOKS`: show the choices and ask, unless the user's words already settle it.

## Saving what you make

Put reading notes and collections in a **new note**, never in the bookshelf, and only when the user asked for a note or file; otherwise answer in the chat. In a note, keep three voices apart:

- **Highlights**: word for word, with the chapter (and the book title when there is more than one book).
- **The user's thoughts**: word for word and nothing else. Do not extend, explain or comment on them in that section: the user will later read whatever is there as something they wrote.
- **Your summary**: in its own section, labelled as written by you from the highlights (for example `## AI 整理`). You have seen only what the user highlighted, not the book, so do not describe what the book as a whole says.
