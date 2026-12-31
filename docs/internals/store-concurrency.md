# Store concurrency, publication and permissions

Replacing a store file while other sessions are reading it is the whole
problem. The answer is a book swap, not a page rewrite: the writer builds the
complete new file, then swaps it in under a lock. A reader therefore sees the
old file or the new one, never a half-written record.

How a store file is replaced, what the lock covers, and what the plugin
does and does not do about permissions. The README states the user-visible
rules and links here.

Daily memory writes publish a complete replacement file under that lock, so concurrent readers see the previous or new complete file rather than a partially appended record. Appending a row therefore rewrites the day file (in addition to the existing timestamp-uniqueness read). On Windows, a reader handle that prevents replacement can make the write refuse after the replacement retry window; the previous bytes remain intact and the caller can retry once the handle closes. This publication rule applies to daily memory files, not append-only evidence, use, rejection, or audit logs; [#198](https://github.com/abogartz/opencode-self-improvement/issues/198) tracks the broader read boundary.

The lock covers one **file**, not the store directory. Two sessions writing different days of the same store therefore do not wait on each other. A directory-wide lock was tried first and lost writes: a whole-file publish waits up to two seconds on Windows for a reader to let go of the destination, and with one lock for the directory that wait stops every other writer in the store. Per file it stops only the writers of that file, which is what the publish's safety check needs. Each locked file has a persistent SQLite lock database. It uses rollback journaling (`DELETE` mode). When the cache exceeds 64 connections, it evicts idle connections and keeps active ones open.

Updates, merge reviews, and snapshot restores share a named lock (`.store-batch.update-order.sqlite`) within a store. Each takes that lock before its day-file locks, so a restore cannot replace either row between consolidation validation and retirement. A writer holds at most one day-file lock at a time. Even a restore for another day can wait behind an update or merge. If the lock times out, the restore returns a busy error and can be retried. Auto-capture coordinates a different resource — how many capture passes may hold the store's single capture seat at once — in its own database (`.capture-gate.sqlite`), created on the first admission when `captureSeatLimit` is on. The one-claim rule: an admission is a single transaction that reaps the seat's expired claims, counts the live ones, and inserts a claim only if the count is under the limit; a claim names its seat key — a constant, one seat per store root, model-independent — the holder process, and an expiry at the request timeout plus a margin, and is released by the holder when its pass finishes. The rule is what bounds concurrent passes across processes without a daemon: every process that shares the store root shares the table, and a claim orphaned by a crashed process expires on its own. The database is local-disk only, like the rest of the store, and carries `0600` permissions.

The store needs reliable SQLite byte-range locks and file renames. SMB, NFS and OneDrive-mounted roots are **not supported**. Set `OPENCODE_MEMORY_DIR` to an absolute path on local disk.

When upgrading from a version that used `<date>.logfmt.lock`, restart every session sharing the store. A session using the old lock file and one using SQLite can both enter the same critical section.

## Detecting damage and choosing a recovery copy

A successful rename publishes all the bytes the writer supplied. Those bytes
can already contain damage. If a day file looks damaged, stop writers and
preserve a private byte copy of the store, including its snapshots and audit
files, before trying another write. A normal append can change the evidence.
Snapshots do not validate the rows they copy. The newest copy can therefore
contain the same damage as the primary. In version 0.55.1 the writer also
reserves the final undo name before writing the bytes. An interruption can
leave a partial or empty copy that undo lists and can report as restored
when the primary is missing. [#817](https://github.com/abogartz/opencode-self-improvement/pull/817)
addresses publication for new copies. It cannot verify existing ones.

### What the current checks miss

In a disposable store with no blocks or other memories, make a single valid row in today's day file. End it
with `content=` followed by one of these byte sequences, including the final
line feed. Run startup, then append a second row with `appendMemory`. In a
separate trial, snapshot the original file, remove the test primary and run
`restoreSnapshot` in admin `check` mode.

| Original bytes after `content=` | Startup `store_rows` | First row after either operation |
| --- | ---: | --- |
| `EF BF BD 0A` (literal U+FFFD) | 1 | `EF BF BD 0A` |
| `E2 82 0A` (incomplete UTF-8 character) | 1 | `EF BF BD 0A` |

Both reads counted zero malformed rows. The direct append created no
snapshot. The restore reported success in both trials. Decoding the file as
text had already made the two inputs indistinguishable. Searching decoded
text for U+FFFD would also flag the valid row.

The malformed counter catches invalid timestamps after checking for `ts`,
`type` and `scope`. A row missing one of those fields is skipped before
the counter runs. The row count excludes blocked memories. It can be zero for an intact file.
Comparing a parsed row with its newly formatted bytes also gives false
alarms. Older rows can contain raw Windows paths inside quotes, and older
writers can append fields after `esc=1`. Both forms can load correctly and
change spelling when formatted again.

### Inspect a private copy offline

From a source checkout, run `bun scripts/inspect-snapshot.ts FILE [EXPECTED_SHA256]`
on a stationary, private copy of one daily memory file or undo snapshot.
The script reads a regular file of up to 64 MiB, with a 1 MiB limit per
physical line. It takes no locks and never modifies the store or restores data.
Keep the file and any reference digest private. Arguments can appear in
shell history and process listings.

The JSON result reports one finding and its one-based line when known.
Exit 0 means the nonblank rows passed the UTF-8, token, required field and
timestamp checks. Exit 1 indicates a finding, including a digest mismatch
or a warning for an empty copy or a missing final newline. Blank type,
scope or content values and embedded NUL bytes can come from the writer.
They produce warnings unless inspection finds a stronger problem. A missing
field or an unsupported escape marker fails the structural check. Exit 2 means
inspection was unavailable, for example because a limit was exceeded.

Use a digest recorded independently for **that exact version**. A mismatch
means the bytes differ, even if only line endings changed. Without a reference,
integrity stays `unverified`. Removing whole rows can leave a well-formed
file. Even a match cannot establish correctness or authorize a restore.

### Proposed safeguards for [#587](https://github.com/abogartz/opencode-self-improvement/issues/587)

Start with a read-only diagnostic during the existing startup read. Check
the original bytes for invalid UTF-8 before decoding, check required fields
and quoting with legacy rules, and report read errors. Count physical lines
before skipping blanks. Report a file identifier, line when known and a
reason without quoting memory text. Do not repair files at startup. A
missing day or a cleanly truncated file needs independent evidence of what
should exist.

A [warm benchmark](https://github.com/abogartz/opencode-self-improvement/issues/587#issuecomment-8037482535)
measured a median 0.097 ms to read and hash a 500-row file and 6.43 ms for
50,000 rows on Windows with Bun 1.4.4. These synthetic measurements exclude
cold startup, publishing the backup and time waiting on the lock. A digest
can detect a change to known bytes but cannot establish that a memory is correct.

Keep recovery explicit. Under the day-file lock, verify the previous bytes
before retaining a backup. Bind the length and digest to an immutable copy
and publish its completion record last. Keep the last verified copy if any
step fails. For whole-file recovery, require an administrator to preserve
the damaged bytes privately, recheck the backup under lock and respect
deletions, rejections and blocks. Stop if preservation or validation fails.
Report omissions and possible loss of newer writes. Session undo can omit rows
private to other repositories when the primary is missing. If no verified
copy exists, report that and leave the files alone.

## Store permissions

On POSIX systems, new store directories use owner-only `0700` permissions and new files use `0600` (subject to a more restrictive umask) — including temporary replacements, snapshots, locks, status files and append-only logs. Accessing an existing store removes group/other permissions from its root, and tightens directories and files as they are written. Old descendants are not migrated recursively: a tightened root already stops other users from reaching them.

Three limits on that guarantee, stated plainly because they are privacy limits.

1. If chmod reports `EPERM`, `EROFS`, `EOPNOTSUPP` or `ENOSYS` — an immutable root, a foreign-owned root, or a mount without chmod support — reads stay available under the existing permissions, so owner-only traversal is **not** guaranteed. Fix ownership, mount support or permissions outside the plugin when that guarantee is required.
2. The modes do not revoke handles that are already open, and they do not protect copies or hard links made outside the private root.
3. On Windows the plugin changes no ACLs; privacy there depends entirely on the directory's existing ACL.

A store root that is itself a symlink is refused; configure its real directory instead. Ancestors outside the store are left as they are.

## Undo snapshots

Each snapshot is written to a private temporary file in `snapshots/`. Only after
the write succeeds does a hard link give the copy its final undo name. If another
writer already used that name, the next timestamp is tried. The filesystem must
support hard links. If publication fails, the snapshot writer returns the error.
A process killed during the copy can leave a `.snapshot-*.tmp` file. Undo ignores
these files. Publication alone cannot detect damage already in the source file.
