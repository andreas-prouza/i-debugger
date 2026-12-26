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
- `src/extension/HostClient.ts`: requests, answers and events of the host program.
- `src/extension/IBMi.ts`: the only file that uses the Code for IBM i API.
- `host/idbg.c`: one program, four entry points (main, debug session handler, program-stop handler, service entry point handler), told apart by `argc`. It includes the other files of `host/` (`HOST_FILES` in `src/shared/hostProgram.ts`), so they stay one module. The entry points share static variables, so the program needs its named activation group.
- `host/test/fake_api.c`: simulated APIs. It follows the IBM documentation; it proves nothing where the documentation is silent.

## Rules

- `host/*.c`, `host/*.h`: C89 style (declarations first, `/* */` comments), as ILE C compiles it.
- Never use characters that depend on the EBCDIC code page in C string literals: `[ ] { } \ ^ ~ | # @ $ !`. This also excludes scan sets like `%[^/]`.
- Input is read without waiting (`O_NONBLOCK`): a handler can take the data between `select()` and `read()`.
- `HOST_VERSION` in `host/idbg.c` and `src/shared/hostProgram.ts` must be equal. Raise it with every change of the host program that is released; the extension then offers the update.
- Bytes of the protocol are UTF-8: compare them with the `U_` constants, never with character literals.
- A handler can interrupt the host program at any time: build output lines in local variables and write them with one call.
- Names that go into CL or shell commands pass the checks in `src/shared/names.ts`.
- No runtime npm packages.
- User-visible changes go into [CHANGELOG.md](CHANGELOG.md) under `[Unreleased]`.


## Documentation

- Update, delete, create or restructure documentation
- Possible new features put into `docs/possible-features.md`
- Possible or founded bugs document in `docs/open-bugs`. Remove them from there when they got fixed