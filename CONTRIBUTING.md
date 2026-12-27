# Contributing

How to build, test and publish i-debugger. How to use it is in the [README](README.md).

## Build and test

```sh
make                     # list of all targets
make test                # needs a C compiler; runs the host program against a simulated IBM i
make install             # builds the VSIX and installs it in VS Code
make deploy HOST=myibmi  # copies the host program to IBM i and builds it
```

Put `HOST`, `LIB` and `DIR` into a file `local.mk` to set them once. Without `make`, use the scripts in `package.json`.

**F5** in VS Code builds the extension and opens a second window with it (*Run Extension*). That window uses your sources instead of an installed i-debugger. Connect to IBM i there with Code for IBM i, and start a debug session. After a change, choose *Restart* in the debug toolbar of the first window.

GitHub runs the tests for every push and pull request ([test.yml](.github/workflows/test.yml)), also with memory checks in the C code (`SANITIZE=1 npm test`).

## Documents

- [docs/host-program.md](docs/host-program.md): installing and testing the host program without VS Code
- [docs/protocol.md](docs/protocol.md): lines between the extension and the host program
- [docs/open-bugs.md](docs/open-bugs.md): known bugs that are not fixed yet
- [docs/FAQ.md](docs/FAQ.md): problems that i-debugger can't fix, for example errors of IBM i
- [docs/possible-features.md](docs/possible-features.md): ideas for later
- [docs/not-possible.md](docs/not-possible.md): ideas that can't be implemented, and why
- [CLAUDE.md](CLAUDE.md): architecture and rules
- [CHANGELOG.md](CHANGELOG.md): add changes that users notice under `[Unreleased]`

## Publish a new version

1. Raise `version` in `package.json` and `package-lock.json`: `npm version 1.2.3 --no-git-tag-version`.
2. In the changelog, give the changes under `[Unreleased]` this version and a date.
3. Commit and push. The Marketplace loads the pictures of the README from GitHub.
4. Run `make publish`. It needs a [Marketplace token](https://code.visualstudio.com/api/working-with-extensions/publishing-extension). Without one, run `make package` and upload the VSIX on the [management page](https://marketplace.visualstudio.com/manage).
