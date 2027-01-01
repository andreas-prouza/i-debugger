# CLAUDE.md

VS Code debugger for IBM i. The extension starts the host program `IDBG` over the SSH connection of Code for IBM i and talks to it over stdin/stdout ([docs/protocol.md](docs/protocol.md)). `IDBG` services the debugged job (`STRSRVJOB`, `STRDBG`) and uses the source debugger APIs of IBM i.

## Commands

```sh
npm run typecheck
npm test                 # typecheck, bundle, host program with simulated IBM i, all tests
SANITIZE=1 npm test      # the same with address and undefined behaviour checks in the C code
npm run package:vsix
```

## Architecture

- `src/shared/`: pure code, no `vscode`, no I/O.
- `src/extension/DebugSession.ts`: debug adapter (DAP). `Variables.ts` has the *Variables* view, `Watches.ts` the watches; both use the session through `SessionContext`. None of them may import `vscode`; everything outside comes through `SessionEnvironment`.
- Debug views: `Frame.view` and `Frame.line` are always the position of the host program, also for variables. Only `shown_position` in `DebugSession.ts` converts it to the view the user has chosen.
- SQL routines are C programs. `src/shared/sqlRoutine.ts` finds the variables of the SQL source and translates their names; the host program knows nothing about it.
- A step in the source of an SQL routine runs all statements of its line: `STEP ... LINE`, `g_line_step` in `host/run.c`, `sql_step` in `DebugSession.ts`. Not in the listing of the C program. The same at an SQL statement in RPG, COBOL and C (`is_embedded_sql`), but not at their other lines, which can have several statements.
- There can be thousands of views: `set_views` in `DebugSession.ts` keeps them by index and by module, so never search all of them for each view.
- IBM i formats the source of SQL routines: `src/shared/sqlSource.ts` maps the lines of the user's `.sql` file, which can have several routines. `client_sources` in `DebugSession.ts` has the mapping (`lines`).
- Conditions that IBM i can't check, and log points: the program really stops, `check_stop` in `DebugSession.ts` decides and lets it run on. Hit counts are counted by the host program (`g_counters`), but by the extension if it has to check the condition or if several breakpoints are at one statement. The same for watches (`WCOUNT`).
- OPM programs (RPG III, CL, COBOL) have no module and no procedure. No API lists their variables: `src/shared/opmSource.ts` finds the names in the source and its `/COPY` members, `FIELDS` of the host program those of the files.
- `stopOnEntry`: `prepare_entry` in `DebugSession.ts` sets hidden breakpoints (`ENTRY_BREAKPOINTS`) before the program starts, by default only if the user has set none in the program. They are removed at the first stop there, or when the user sets an own one. IBM i only tells the module where a program starts (`find_entry_module` in `host/entries.c`); the main procedure is found by name in it.
- Watches need a hidden breakpoint at every call of the program (`prepare_watches`, `renew_watches`). It must be at the statement for the call (`find_call_line` in `host/entries.c`), never at the first one with code: that can be the head of a loop. C has no such statement, and OPM CL needs both (`add_start_breakpoint`).
- Arrays: `array_use` in `Variables.ts` finds the current occurrence and the number of used elements, in RPG from variables of the compiler (`_QRNU_...`), in COBOL with `src/shared/cobolSource.ts`.
- Own breakpoints and steps of the host program that the client doesn't know: `g_renewals` (old watches), `g_wakes` (watches in C, `wake_watches`), `g_loops` (second check of a `WHILE` in SQL) and `g_parts` (statements with several lines). At a stop, IBM i reports the last line of such a statement: compare lines with `same_statement` or `listed_line`.
- `host/bound.c`: other programs. `BOUND` finds bound service programs, `CALLED` called programs (slow, so only if a breakpoint isn't found otherwise).
- `src/extension/history.ts`: the *History* view. `moveBreakpoints.ts`: breakpoints in sources without a local file, taken over from an ended session. The number of such a source (`source_reference`) contains the session; compare it with `is_same_source`.
- *Attach to Job*: `attach` in `extension.ts` takes the programs from the call stack of the job (`to_called_programs` in `src/shared/jobs.ts`). IBM i lets a job stop while it waits for the answer to a message (seen on 7.5), so `stopOnAttach` is only a pause.
- The view *Service Entry Points* (`serviceEntries.ts`) has one host program for each entry that is on. `BackgroundSession.ts` runs its `DebugSession` without VS Code until a job is caught, then `take` hands it over, and VS Code gets the events that were kept. From then on, the job waits: no questions to the user until the session has started. Only one job per entry at a time, and the entry waits again in `ended`. Every `wait` has a new `turn`: check it after each `await`.
- `src/shared/profileSettings.ts`: the settings of a debug profile that *Edit Debug Profile* (`editProfile.ts`) can change. A new attribute of `launch.json` belongs there, too.
- `src/extension/HostClient.ts`: requests, answers and events of the host program.
- `src/extension/IBMi.ts`: the only file that uses the Code for IBM i API, also the entries of its *Object Browser* (`browser_object`).
- `host/idbg.c`: one program, four entry points (main, debug session handler, program-stop handler, service entry point handler), told apart by `argc`. It includes the other files of `host/` (`HOST_FILES` in `src/shared/hostProgram.ts`), so they stay one module. The entry points share static variables, so the program needs its named activation group.
- `host/test/fake_api.c`: simulated APIs. It follows the IBM documentation; it proves nothing where the documentation is silent.

## Rules

- `host/*.c`, `host/*.h`: C89 style (declarations first, `/* */` comments), as ILE C compiles it.
- Never use characters that depend on the EBCDIC code page in C string literals: `[ ] { } \ ^ ~ | # @ $ !`. This also excludes scan sets like `%[^/]`.
- Input is read without waiting (`O_NONBLOCK`): a handler can take the data between `select()` and `read()`.
- `HOST_VERSION` in `host/idbg.c` and `src/shared/hostProgram.ts` must be equal. Raise it with every change of the host program that is released; the extension then offers the update. During development it also notices other sources with the same version: `build.sh` writes a checksum of `HOST_FILES` into the text of the program. The list in `build.sh` must have the same order.
- Bytes of the protocol are UTF-8: compare them with the `U_` constants, never with character literals.
- Put every call of a debugger API into `do { ... } while (try_again(&ec));`: it fails for a moment when another session with the same program starts or ends.
- A handler can interrupt the host program at any time: build output lines in local variables and write them with one call. It can also add programs and views, so keep the index of an entry and never a pointer to it. Add entries only with `add_program` and `append_view`. The lists of breakpoints work the same way: take the room for a new entry from `list_with_room`, start again if `g_list_changes` is another number afterwards, and raise it with every change.
- At a stop, the answer of an earlier command can be missing until the program goes on ([docs/protocol.md](docs/protocol.md)). Never wait for it in the extension. Data that is loaded only once goes through `cached`, and its map belongs into `forget_pending` at a stop.
- Names that go into CL or shell commands pass the checks in `src/shared/names.ts`.
- No runtime npm packages.
- User-visible changes go into [CHANGELOG.md](CHANGELOG.md) under `[Unreleased]`.

## Implementation

- After implementation of a feature 
  1. Do a review
  2. Run all tests 
  3. Fix detected bugs
  4. If a bug has been fixed, start again from 1.
- When all work has been finished do a deep review before commit


## Documentation

- Update, delete, create or restructure documentation
- Possible new features put into `docs/possible-features.md`
- Ideas that are not possible to implement move to `docs/not-possible.md`, with the reason
- Possible or founded bugs document in `docs/open-bugs`. Remove them from there when they got fixed. If a fix is not possible, move them to `docs/FAQ.md`