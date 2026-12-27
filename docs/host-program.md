# The host program IDBG

i-debugger needs a program on IBM i that sets the breakpoints and reads the variables. By default it is `IDEBUGGER/IDBG`.

## Installation

When you start a debug session, i-debugger checks if the program is there. If not, it asks you first. Then it copies the source to IBM i, compiles it and removes the copied files. The library is created if it doesn't exist.

It asks again when a new version of the extension needs a new host program, or when the program has the same version but was built from other sources. In the second case you can also start without the update, for example because other users of the library need that program. For this check, the text of the program contains the version and a checksum of the sources (`DSPOBJD OBJ(IDEBUGGER/IDBG) OBJTYPE(*PGM)`).

If the program can't be used because you have no authority to it or to its library, i-debugger tells you and doesn't offer the installation.

- **Another library:** change the setting `i-debugger.hostLibrary` before the installation.
- **Install it at any time:** run the command *i-debugger: Install Host Program on IBM i*.
- **Updates:** an update replaces the program for everybody who uses this library. Debug sessions that are active at that time will fail.

## Install and test it without VS Code

You can also build and try the host program in an SSH session, for example to find out why debugging doesn't work. Copy the folder [host](../host) to the IFS:

```sh
sh build.sh                    # creates IDEBUGGER/IDBG, or: sh build.sh MYLIB
sh try.sh MYLIB/MYPGM 25       # submits the program and lists what works with a breakpoint at line 25
```

The program must run without parameters. If a result is NO:

| Result | Reason |
|---|---|
| 1. The host program runs over SSH | See the messages above the result, for example a missing library |
| 2. It is attached to the job | Usually authority: you need `*USE` for the commands `STRSRVJOB`, `STRDBG` and `ENDSRVJOB` (CPD0032 names the command), and `*CHANGE` for the program, or `*USE` and the special authority `*SERVICE`. For the job of another user, you also need authority to that user profile (CPF3676) |
| 3. The system reports the released job (`*RLSJOB`) | The program starts before breakpoints are set |
| 4. The breakpoint is set | `DBGVIEW` is missing, or there is no code after that line |
| 5. The stop handler is called while the host program waits | Please open an issue |
| 6. Stepping works | See the message of answer 5 |
