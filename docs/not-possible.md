# Not possible

Ideas for i-debugger that can't be implemented, and why. Ideas that could be done are in [possible-features.md](possible-features.md).

## Contents of LOB locators

**Idea:** show the text behind a `CLOB_LOCATOR`, `BLOB_LOCATOR` or `DBCLOB_LOCATOR` in RPG, COBOL or C, not only its number.

**Why not:** a locator is only a number that Db2 for i has given to a value. The value isn't in the storage of the program, so the debugger of IBM i has nothing to read. Only SQL can get it, for example with `VALUES SUBSTR(:locator, 1, 100)`, and it must run in the debugged job and in the same transaction, because no other job knows the number. The debugger APIs can't run an SQL statement in the debugged job.

**What works instead:** in a program with embedded SQL, a host variable of the type `CLOB(n)`. It has the text itself, and that is shown.

## Service entry points for OPM programs

**Idea:** wait for the next job of a user that calls a program in RPG III, OPM CL or OPM COBOL.

**Why not:** the debugger of IBM i has service entry points only for ILE. `SBREAK`, the debug command that sets one, is a syntax error for an OPM program (CPF7E15, seen on 7.5), and no API does the same. A breakpoint doesn't help: it only works in a job that is already serviced, and the job isn't known before the call.

**What works instead:** a service entry point in an ILE program that calls the OPM program, or attach to the job if it is already running.
