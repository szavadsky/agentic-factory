# Goal: bookmarks manager

Build `bookmarks`, a command-line bookmarks manager that keeps a durable local
collection of URLs with tags and free-text notes. Node.js 20+ built-ins only:
no package dependencies, no network at run time.

## Layers

### store

[[StoreLayer]] Owns the collection file: read it, write it, and give every
record a stable id. A save is atomic, so a crash never leaves a half-written
collection. The layer knows nothing about commands or output.

Acceptance:

- reading a missing file returns an empty collection;
- a save replaces the file atomically and keeps insertion order;
- an id is unique among the records of one collection.

### query

[[QueryLayer]] Filters the in-memory collection by tag and by text in the URL
or note, case-insensitively, in stored order. It reads no file and prints
nothing.

Acceptance:

- a tag filter returns only records carrying that tag;
- a text filter matches URL and note substrings;
- a tag and a text filter combine with AND.

### cli

[[CliLayer]] The `bookmarks` executable parses arguments, calls store and
query, and prints their results. It knows no storage format beyond the store's
interface.

Acceptance:

- `bookmarks add <url> [--tag <tag>]... [--note <text>]` stores one record and
  prints its id;
- `bookmarks list [--tag <tag>] [--text <text>]` prints one line per record;
- `bookmarks remove <id>` deletes one record and prints `removed`;
- an unknown command exits non-zero and prints usage on stderr.

## Constraints

- One collection file at `$BOOKMARKS_FILE`, defaulting under the user's data
  directory.
- `node --test` passes and needs no network.

## Done when

Each layer is implemented behind its own interface, `node --test` passes, and
the README documents every command with one example.
