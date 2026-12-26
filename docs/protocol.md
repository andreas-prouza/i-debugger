# Protocol between the extension and IDBG

The extension starts `system -bs "CALL PGM(IDEBUGGER/IDBG) PARM('IDEBUGGER')"` over SSH and uses its stdin and stdout. Without the option `-i`, `system` runs the program in a job of its own that doesn't allow threads; `STRDBG` needs that (CPF1992).

- One message per line, fields separated by tab, UTF-8.
- Control characters and `%` inside a field are written as `%XX`.
- Lines that don't fit this format (messages of the `system` command) are only logged.

## Commands

`<id> <command> <arguments>`

| Command | Arguments | Answer |
|---|---|---|
| `HELLO` | | host version |
| `ATTACH` | job, held (0/1), update production files (0/1), programs, service programs. Lists are comma separated | |
| `VIEWS` | | one data line per view: index, program, library, type, module, view type, description, language as a file extension (`rpgle`, `clle`, ..., empty = unknown) |
| `FILES` | view | one data line per segment: file index, file, first line, number of lines |
| `SOURCE` | view | one data line per source line |
| `MAP` | view, line, other view of the same module | line of the other view, 0 = it doesn't show this position |
| `BREAK` | view, line, condition (optional, for example `COUNT = 5`) | line the breakpoint really is on, its line in the statement view |
| `CLEAR` | view, line | line, line in the statement view |
| `EVAL` | expression, view and line (optional: the scope, for example a caller), thread (optional) | data lines: name, value, state, see [Long values](#long-values) |
| `PART` | first part of an expression that is too long for one field. The next `EVAL` puts all parts in front of its own expression | |
| `WATCH` | variable, view and line (the scope), thread (empty for a global variable), local variable (0/1) | number of the watch, watched bytes, size of the variable |
| `UNWATCH` | number of the watch. After an error, `IDBG` ignores this watch | |
| `THREADS` | | one data line per thread: thread, initial thread (0/1), state (0 = runs, 1 = stopped, 2 = waits for the stopped one) |
| `STACK` | thread (optional) | one data line per call stack entry, the current position first: program, library, module, procedure, statement number, view (-1 = no debug data), line |
| `VARS` | view, procedure, line and thread (needed for C and C++) | one data line per variable: `LOCAL` or `GLOBAL`, `SCALAR`, `ARRAY`, `STRUCTS` (array of a data structure) or `POINTER` (C and C++), type number of IBM i (for an array of its elements, for a pointer of its target, 0 = unknown), bounds (`1:500,1:3`), name |
| `DESCRIBE` | view and line (the scope), thread, C expressions separated by commas | the same as `VARS`, always with `GLOBAL`. Expressions the debugger doesn't know are left out |
| `STEP` | `OVER`, `INTO` or `OUT`, thread (optional) | |
| `GO` | | |
| `SKIP` | | go on after a watch as if it had not stopped the program: a step or step out goes on |
| `PAUSE` | | |
| `QUIT` | end the job (0/1) | |
| `SEPSTART` | `*PGM` or `*SRVPGM`, program | |
| `ENTRY` | procedure (empty = main procedure) | view and line of its first statement, procedure. An error with the names if the main procedure is not clear |
| `SEP` | view, line, user | |
| `SEPNEXT` | | catch one more job |

A view is given by its index. `*TEXT` is the first source view.

IBM i has one breakpoint per statement, not per view. If two views have a breakpoint at the same statement, `CLEAR` in one of them removes both, so the extension sets the other one again.

A thread is given by its ID, 16 hex digits. Without it, the command uses the thread that has stopped.

`STEP`, `SKIP`, `EVAL`, `STACK`, `WATCH`, `VARS` for C and `DESCRIBE` need a stopped program.

`STEP OUT` has no function on IBM i: `IDBG` sets breakpoints on all statements of the caller and removes them at the next stop. A stop in a deeper, recursive call or in another thread is skipped. A breakpoint with a condition is replaced by one without for this time, and set again afterwards.

A step goes on after a breakpoint, a watch or a pause, and no API ends it. After `GO`, `IDBG` ignores the stop at its end. A new `STEP` replaces it.

IBM i doesn't tell which procedure is the main one. `ENTRY` takes the one with the name of the module, then `main`, then the only one. Everything else is an error.

## Answers

- `D <id> <fields>`: data line, any number
- `R <id> OK <fields>`: last line of an answer
- `R <id> ERR <message ID> <text>`

## Events

| Event | Fields |
|---|---|
| `E HOST` | version. The host program is running |
| `E READY` | Breakpoints can be set. The held job waits for `GO` |
| `E STOP` | stop reasons (10 flags as passed by IBM i), program, library, type, module, statement line, view (-1 = none), line, message ID, message text, thread, number of the watch (0 = none) |
| `E UNWATCH` | number of a watch that IBM i or `IDBG` has removed, because the variable doesn't exist any more |
| `E ENDED` | The debugged job has ended |
| `E SEP` | job that came to the service entry point. It waits for `GO` |
| `E LOG` | message ID, text |
| `E CLOSED` | `ENDDBG` and `ENDSRVJOB` are done |

## Batch session

```
extension                         IDBG                             debugged job
SBMJOB ... HOLD(*YES)  ------------------------------------------>  *JOBQ
ATTACH                 ------>    STRSRVJOB, STRDBG, RLSJOB  ---->  released
                       <------    READY (session handler *RLSJOB)
BREAK ...              ------>    QteAddBreakpoint
GO                     ------>    handler returns  -------------->  runs
                       <------    STOP (stop handler called)  <---  stopped at the breakpoint
EVAL, STEP, GO ...     ------>    handler returns  -------------->  runs
```

An attached job is the same without `SBMJOB` and `RLSJOB`; `READY` follows the answer to `ATTACH`.

## Service entry point

Two host programs are needed: one catches the job, the other one debugs it.

```
extension                   first IDBG                second IDBG        any job
SEPSTART, ENTRY, SEP  --->  STRDBG, SBREAK
                      <---  SEP job  <--------------------------------   calls the program, waits
ATTACH job            ----------------------------->  STRSRVJOB, STRDBG
GO                    --->  handler returns  -------------------------->
                      <-----------------------------  STOP  <---------   stops at the same line again
QUIT                  --->  ENDDBG
```

What the system does (seen on 7.5, not documented):

- The attached job stops at the service entry point again, also without a breakpoint. The stop reasons are `0110000000`.
- `SBREAK ... WHEN condition` is accepted, but a job that comes there waits forever and the handler isn't called. So the extension checks the condition after `STOP`.
- A job that was serviced isn't caught again. For its next calls, the extension sets a breakpoint with the condition.
- The job in the parameters of the handler is user, name, number. IBM documents name, user, number.

## Watches

What the system does (seen on 7.5, partly documented):

- `WATCH` must be alone in a command, so the scope is set with a separate `QUAL` before it. `EVAL %LOCALVARS` needs that, too.
- Not more than 128 bytes can be watched. Of a larger array in RPG, `WATCH` without a length only takes the first element. Arrays of C are refused; `WATCH *name : length` works.
- The address is fixed. After the end of a procedure, its storage is used again, and the watch stops the program at any other place. `IDBG` then looks for the procedure in the call stack. If it is gone, `IDBG` removes the watch, sends `UNWATCH` and lets the program run on. A step that is active goes on.
- There are no conditions. The extension checks them after `STOP` and sends `SKIP` if they are not met.
- A new call of the procedure often gets the same storage. Then the watch stays, but the first value that is set before the first line of the procedure is no stop.
- The stop handler gets the position in another format than for a breakpoint, and the number of lines isn't set.

## Long values

A field of a command has up to 2047 bytes, a line up to 4095. `IDBG` refuses everything longer, it never runs a command that is cut off. A long expression, for example `NAME = '...'`, is sent as `PART`, `PART`, ..., `EVAL`.

A long value has several data lines with the same name. The state is `MORE` in all but the last one. The state of the last one:

| State | |
|---|---|
| empty | The value is complete |
| `CUT` | Only the start of the value is known. The extension doesn't assign it to the variable and doesn't compare it in a condition |

What the system does (seen on 7.5, partly documented):

- `EVAL` returns at most 1024 characters of a character variable. `IDBG` then asks `ATTR` for its size (in bits) and reads it again with `EVAL name :C size`.
- More than 65535 is an error (CPF7E5B). A length that is too large returns what is behind the variable in storage.
- `:C` returns the storage. If the length is varying, that is the current length in 2 or 4 binary bytes, the value, and then old data.
- Without `:C`, a value with a varying length is padded to its size or to 1024 characters.
- `ATTR` has the class 30 for a fixed length.
- An empty text, `NAME = ''`, is an error (CPF7E15).
- After an assignment, the name in the result is the whole expression, `NAME = 'ABC'`.

`IDBG` only uses the second value if it starts with the first one.

## Variables of C and C++

`QteDumpModuleVariables` doesn't work for these languages (CPF956E). `IDBG` evaluates `%LOCALVARS` and asks for the attributes of everything that looks like a pointer, because arrays do, too. If a variable has a name the debugger can't read, for example `null`, this fails for the whole block. Then the variables of the procedure without its inner blocks are returned.

Nothing lists the global variables. The extension takes the names from the source and lets `DESCRIBE` decide which of them exist.

C++ functions have other names in the call stack (`next__5OrderFi`) than in the debug data (`Order::next(int)`). `IDBG` compares the class and the name. If two functions still match, only the stop position gets a line.
