# Open bugs

Bugs that are known and not fixed yet. When one is fixed, remove it here and add it to the [changelog](../CHANGELOG.md). Ideas for new features are in [possible-features.md](possible-features.md).

## Variables

- **A text can't be cleared.** An empty value in the *Variables* view fails with CPF7E15, because the debugger of IBM i doesn't accept `''`. One blank works, but gives a `VARCHAR` the length 1.
- **`GRAPH` variables are shown with control characters.** The value has the shift-out and shift-in characters of DBCS around it, also if it is blank.
- **A part of a UTF-8 text is filled up with `@`.** `%SUBSTR(NAME 1 5) = 'ab'` in the *Debug Console* still uses the wrong blanks of the debugger if the text is shorter than the part. An assignment to the whole variable is correct.
- **Characters that the CCSID of the job doesn't have are replaced** when a value is assigned to a variable without an own CCSID, or to a `UCS2` variable. There is no message.

## SQL procedures, functions and triggers

- **A text can't be changed.** The debugger of IBM i has no assignment for a `char` array in C. i-debugger shows a message.
- **Break on Value Change stops before the variable is ready.** SQL sets the null indicator after the value. If the variable was `NULL` before, it is still shown as `NULL` at this stop, until the next step.
- **`NULL` in the condition of a breakpoint is a number.** IBM i compares the value in storage, usually 0. In the condition of a watch, `NULL` is never equal to anything.
- **The condition of a service entry point isn't checked.** At the first line, the parameters have no values yet. The first job is debugged, with a message.

## Debug views and breakpoints

- **Old breakpoints in a source from IBM i can hide each other.** This happens if the same source without a local file has breakpoints from several debug sessions. VS Code keeps them as different sources, for i-debugger they are the same one. Only the breakpoints that VS Code sends last are active.
- **The call stack selection is lost.** After *Switch Debug View* for a caller, VS Code selects the top of the call stack again.
