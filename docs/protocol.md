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
| `BREAK` | view, line, condition (optional, for example `COUNT = 5`) | line the breakpoint really is on |
| `CLEAR` | view, line | line |
| `EVAL` | expression, view and line (optional: the scope, for example a caller) | one data line per value: name, value |
| `STACK` | | one data line per call stack entry, the current position first: program, library, module, procedure, statement number, view (-1 = no debug data), line |
| `VARS` | view, procedure | one data line per variable: `LOCAL` or `GLOBAL`, `SCALAR`, `ARRAY` or `STRUCTS` (array of a data structure), type number of IBM i, bounds (`1:500,1:3`), name |
| `STEP` | `OVER`, `INTO` or `OUT` | |
| `GO` | | |
| `PAUSE` | | |
| `QUIT` | end the job (0/1) | |
| `SEPSTART` | `*PGM` or `*SRVPGM`, program | |
| `ENTRY` | procedure (empty = main procedure) | view and line of its first statement, procedure. An error with the names if the main procedure is not clear |
| `SEP` | view, line, user | |
| `SEPNEXT` | | catch one more job |

A view is given by its index. `*TEXT` is the first source view.

`STEP`, `EVAL` and `STACK` need a stopped program.

`STEP OUT` has no function on IBM i: `IDBG` sets breakpoints on all statements of the caller and removes them at the next stop. A stop in a deeper, recursive call is skipped. A breakpoint with a condition is replaced by one without for this time, and set again afterwards.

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
| `E STOP` | stop reasons (10 flags as passed by IBM i), program, library, type, module, statement line, view (-1 = none), line, message ID, message text |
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
