# Protocol between the extension and IDBG

The extension starts `env -i QIBM_MULTI_THREADED=N system -ebs "CALL PGM(IDEBUGGER/IDBG) PARM('IDEBUGGER')"` over SSH and uses its stdin and stdout. Without the option `-i`, `system` runs the program in a job of its own that doesn't allow threads; `STRDBG` needs that (CPF1992). That job allows threads, too, if the ILE environment variable `QIBM_MULTI_THREADED` is `Y`, for example for the whole system (`ADDENVVAR ... LEVEL(*SYS)`). A variable of the same name in the SSH shell isn't enough to change that: only the option `-e` of `system` copies it to ILE. `env -i` keeps all others out.

- One message per line, fields separated by tab, UTF-8.
- Control characters and `%` inside a field are written as `%XX`.
- Lines that don't fit this format (messages of the `system` command) are only logged.

## Commands

`<id> <command> <arguments>`

| Command | Arguments | Answer |
|---|---|---|
| `HELLO` | | host version |
| `ATTACH` | job, held (0/1), update production files (0/1), programs, service programs, CCSID (empty: that of the job, see [CCSID of the job](#ccsid-of-the-job)). Lists are comma separated. If `STRDBG` refuses a program of an active job, `IDBG` leaves it out, see [Refused programs](#refused-programs) | |
| `VIEWS` | | one data line per view: index, program, library, type, module, view type (`*TEXT`, `*LISTING` or `*STATEMENT`), description, language as a file extension (`rpgle`, `clle`, ..., empty = unknown) |
| `FILES` | view | one data line per segment: file index, file, first line, number of lines |
| `SOURCE` | view | one data line per source line. A second field `1`: this line can't be read, for example because its copybook was deleted. If that is true for all lines, the answer is the error of IBM i |
| `MAP` | view, line (or `line:scope`), other view of the same module | line of the other view, 0 = it doesn't show this position |
| `BREAK` | view, line, condition (optional, for example `COUNT = 5`), hit count (optional: `EQ`, `NE`, `LT`, `LE`, `GT`, `GE` or `MOD` and a number, for example `GE 10`), number of hits so far | line the breakpoint really is on, its line in the statement view. If it replaces one with a hit count: the number of hits of that one |
| `CLEAR` | view, line | line, line in the statement view, number of hits if it had a hit count |
| `COUNT` | view, line, number of hits | adds hits to a breakpoint with a hit count and returns the new number |
| `BOUND` | | number of new views, `0`. Adds the service programs that the known programs are bound to, see [Bound service programs](#bound-service-programs) |
| `CALLED` | | number of new views, `1` if there are programs that were not looked at so far: the client can send it again. Adds the programs that the known ones call, see [Called programs](#called-programs) |
| `FIELDS` | view | one data line per name of a field in the files that the program uses |
| `MEMBER` | library (empty = library list of the debugged job), file, member | one data line per line of the source member |
| `CCSID` | CCSID for the texts of the debugged job from now on, 0 = that of the job | the CCSID that is used now |
| `EVAL` | expression, view and line (optional: the scope, for example a caller), thread (optional), `ALL` (optional: read more than 65535 characters; `ALL 70000`: only so many bytes of a text with a fixed length), CCSID of a text that is read with format `:s` (optional: the debugger doesn't know it) | data lines: name, value, state, see [Long values](#long-values) |
| `PART` | first part of an expression that is too long for one field. The next `EVAL` puts all parts in front of its own expression | |
| `SIZE` | variable, view, line, thread | `FIXED`, `VARYING` or empty (no text), bytes with those of the length, CCSID, see [Assign a text](#assign-a-text) |
| `CHECK` | text, `1` = with the bytes, CCSID (optional) | number of bytes in the CCSID of the job, and with `1` the first 32 of them in hexadecimal. An error if the job doesn't have all characters. With a CCSID, it counts for this one, and the text is in hexadecimal, as for `TEXT` |
| `TEXT` | variable, view, line, thread, offset and end with a blank between them, text | number of bytes. Writes the bytes of a text into a variable the debugger has no assignment for: a `char` array in C, or a text with `CCSID(*HEX)`. With a CCSID behind the end, the text is converted to it. It is then sent as the hexadecimal digits of its UTF-8 bytes, because the job may not have all characters |
| `WATCH` | variable, view and line (the scope), thread (empty for a global variable), local variable (0/1) | number of the watch, watched bytes, size of the variable |
| `UNWATCH` | number of the watch. After an error, `IDBG` ignores this watch | number of hits if it had a hit count |
| `WCOUNT` | number of the watch, hit count as for `BREAK` (empty = none), number of hits so far, `1` = only count the changes that certainly meet `WCOND` | number of hits of the last hit count |
| `WCOND` | number of the watch, view, line, checks (empty = none) | `IDBG` doesn't send the stops that certainly don't meet the checks, see [Watches](#watches) |
| `WKEEP` | number of the watch of a local variable, view, line of the statement view of its module where its procedure is called | `IDBG` sets the watch again there in every call. The client needs a breakpoint at this line, usually with the hit count `LT 0` |
| `THREADS` | | one data line per thread: thread, initial thread (0/1), state (0 = runs, 1 = stopped, 2 = waits for the stopped one) |
| `STACK` | thread (optional) | one data line per call stack entry, the current position first: program, library, module, procedure, statement number, view (-1 = no debug data), line, scope: its line in the statement view (0 = not known) |
| `VARS` | view, procedure, line and thread (needed for C and C++) | one data line per variable: `LOCAL` or `GLOBAL`, `SCALAR`, `ARRAY`, `STRUCTS` (array of a data structure) or `POINTER` (C and C++), type number of IBM i (for an array of its elements, for a pointer of its target, 0 = unknown), bounds (`1:500,1:3`), name |
| `DESCRIBE` | view and line (the scope), thread, C expressions separated by commas | the same as `VARS`, always with `GLOBAL`. Expressions the debugger doesn't know are left out |
| `STEP` | `OVER`, `INTO` or `OUT`, thread (optional), `LINE` (optional, for `OVER` and `INTO`: go on until the program is in another line) | |
| `GO` | | |
| `SKIP` | | go on after a watch or a breakpoint as if it had not stopped the program: a step or step out goes on |
| `PAUSE` | | |
| `WAITS` | | the message of the job was answered: if it waits for another one, there is a new event `E WAITS` |
| `QUIT` | end the job (0/1) | |
| `SEPSTART` | `*PGM` or `*SRVPGM`, program | `ENTRY` and `SEP` after it are for this program. Can be repeated: for another program, or for the same one after a compilation |
| `ENTRY` | procedure (empty = main procedure) | view and line of its first statement, procedure, view type. With a name, also one data line with these fields per module that has a procedure of this name; the answer is the first one. An error with the names if the main procedure is not clear. `*`: all procedures that can be the main one, one data line for each. If the statement view has a line for the call of the procedure, two more fields: this view and its line, see [Watches](#watches) |
| `SEP` | view, line, user | |
| `SEPNEXT` | `*PGM` or `*SRVPGM`, program (empty for all) | catch one more job |
| `SEPEND` | `*PGM` or `*SRVPGM`, program | don't wait for this program any more |

A view is given by its index. `*TEXT` is the first source view.

A source view without the copybooks has a wrong position for their statements (seen on 7.5): the line of `/include` in RPG, any line of the main source in C and C++. So for a stop and for the call stack, `IDBG` takes another source view of the module if that one shows the statement in a file that the first one doesn't have. It must also have the file of the first one, because SQL programs have views of their generated source, too. If there is no such view and the line belongs to another procedure, `IDBG` takes the listing, which has the line of `#include`.

A view can have lines of several files. If IBM i can't read one of them, `QteRetrieveViewText` returns the lines before it together with the error (CPF9598, CPF9565). The next call starts at the gap and returns no lines, and the last 4 bytes of the message data are the number of lines that are missing (seen on 7.5). `SOURCE` goes on after them.

Without `DBGVIEW(*SOURCE)`, the SQL precompiler leaves a view of its temporary source in `QTEMP/QSQLTEMP...`. It is deleted after the compilation, and `SOURCE` returns CPF9598 (seen on 7.5). So `IDBG` takes the listing for its lines, and this view only if there is no listing.

If even the listing has a line of another procedure, `IDBG` sends `LOG` with the compile option that helps, once per module. Not for SQL routines: there, a line of the source often has statements of several procedures of the C program.

If the line of a call stack entry stands for several statements, the debugger would take the variables of the first one. `IDBG` then uses the line of the statement view as the scope (`exact_scope`); `QUAL` accepts it in all languages. The view and line alone don't tell two entries with the same line apart. So wherever a command has a view and line as the scope, the line can be `line:scope` with the scope from `STACK`, for example `1:12`.

For the same reason, `ENTRY` returns the statement view if no other view has a right line for the procedure. `BREAK` and `SBREAK` work there, too.

In C, the line of a function above its first statement can map to the first statement of a header (seen on 7.5 with `OPTION(*SHOWUSR)`). `BREAK` skips such lines.

IBM i has one breakpoint per statement, not per view. If two views have a breakpoint at the same statement, `CLEAR` in one of them removes both, so the extension sets the other one again. If there are several at one statement, it has no condition, and the extension checks them after `STOP`.

If the statement view has several lines with the same statement number, they are parts of one statement. That is a condition over several lines in C, a `WHILE` or `IF` in SQL, or `ENDFOR` and `ENDDO` in RPG. For one breakpoint, IBM i stops at each part, and always reports the last one (seen on 7.5). Nothing in the stop tells whether this is the same pass. So when the client lets the program go on from a breakpoint there, `IDBG` makes a step of its own to the end of the statement, and the client only gets one stop.

A `WHILE` of SQL checks its condition at two places of the generated C program: before the first pass and after the last statement of the loop. IBM i only sets the breakpoint at the first one. `IDBG` sets a second one with the same condition, and both share the hit count.

A jump label in SQL, for example at the end of a loop with a name, is a statement without code. IBM i then reports it for a breakpoint at the next statement (seen on 7.5). `IDBG` reports the breakpoint.

If IBM i can't check a condition at the stop, the flags are `0001000000`, without that of the breakpoint (seen on 7.5). `IDBG` then sets both, and the extension checks the condition. That happens for `name == 'ABC'` with a `char` array in C: `BREAK` accepts it.

IBM i has no log points. The extension does that after `STOP`, too, and sends `SKIP`.

IBM i has no hit counts either. `IDBG` counts in its stop handler and only sends `STOP` if the hit count is met. So the client only sends a hit count if there is no other breakpoint at the statement, and if IBM i checks the condition. Otherwise, the extension counts. The same for a watch, with `WCOUNT`. When a condition is replaced during a step out, `IDBG` doesn't count: the extension checks the condition and sends the hit with `COUNT`.

The statement view must not be the first view of a module that is registered: `QteMapViewPosition` then ends `IDBG` (seen on 7.5). So `register_view` registers another view of the module before.

A thread is given by its ID, 16 hex digits. Without it, the command uses the thread that has stopped.

`STEP`, `SKIP`, `EVAL`, `STACK`, `WATCH`, `VARS` for C and `DESCRIBE` need a stopped program.

`STEP OUT` has no function on IBM i: `IDBG` sets breakpoints on all statements of the caller and removes them at the next stop. A stop in a deeper, recursive call or in another thread is skipped. A breakpoint with a condition is replaced by one without for this time, and set again afterwards; the extension checks the condition. If the client skips a breakpoint in a deeper call, the step out goes on. If it ends at a breakpoint of the client, the stop has both flags, `0110000000`.

A step goes on after a breakpoint, a watch or a pause, and no API ends it. After `GO`, `IDBG` ignores the stop at its end. A new `STEP` replaces it.

A line of an SQL routine has 10 to 30 statements of the generated C program. With `STEP ... LINE`, `IDBG` steps on in its stop handler as long as a step ends in the same line, because every round trip to the client takes much longer. If something else stops the program there, for example a breakpoint or a watch, `STOP` has no flag for the step, and its last field tells that the line has not ended. After `SKIP`, the step goes on. The extension ignores a breakpoint there, apart from its log point and hit count, because the program has already stopped in this line. It also steps on at a line that is only `THEN`, `ELSE` or `DO`.

An SQL statement in RPG, COBOL or C has 2 to 6 statements of the precompiler, all at its first line, in fixed format at its last one (seen on 7.5). The extension uses `LINE` there, too, if the text of the line has `EXEC SQL` or `END-EXEC` and the source view is shown.

IBM i doesn't tell which procedure is the main one, only its module (`QCLRPGMI`). `ENTRY` only looks in this module of the first program of `ATTACH`. A module in RPG with `MAIN(...)` has the procedure `_QRNI_GLOBAL`, a module with the cycle doesn't (seen on 7.5). Then `ENTRY` looks for the name in the control statements of the source or the listing, in the first 500 lines. Otherwise, or if it finds no name there, it takes the one with the name of the module, then `main`, then the only one. Everything else is an error, also if the module has no debug data. If IBM i doesn't tell the module, or the program has no debug data at all, it looks in all modules, and in all programs.

For `stopOnEntry`, the extension sets a breakpoint at the first statement of the main procedure before the first `GO`. If that one isn't known, it asks for `ENTRY *` and sets one in every procedure of the module, or of the program if the module has no debug data: the first call is the start of the program. At this stop, it removes all of them.

`IDBG` finds the views of a program that isn't in `ATTACH` at the first stop in it. The extension notices a view it doesn't know, reads `VIEWS` again and sets the breakpoints that belong to the new program before it reports the stop to VS Code. If the breakpoints of a source are in another one with the same name, because only that one was known, it moves them.

### Statement types

The statement view of `QteRetrieveStatementView` has a type for each statement. The documentation doesn't list all of them. Seen on 7.5:

| Type | Statement |
|---|---|
| 2, 3 | entry and exit of a procedure |
| 5 | normal |
| 6 | start of a block: `PGM`, `BEGSR`, a paragraph in COBOL |
| 7 | end of a block: `ENDPGM` in ILE CL, `ENDSR` |
| 8 | `STOP RUN`, `GOBACK` |
| 10 | only calls something: `one();`, `EXSR` and `CALL` in RPG, `CALL` in ILE CL and COBOL, `PERFORM`. In C and OPM CL, calls have the type 5 |
| 11 | OPM COBOL: after a call, the same instruction as the next statement |

The first statement of a procedure is the first one of the type 5 or 10. *Step Out* can return to these, and to 3, 7 and 8.

### OPM programs

RPG III, CL and COBOL programs without ILE. `STRDBG` needs `OPMSRC(*YES)`. Seen on 7.5:

- They have no module, no procedure and no descriptions of their views. `IDBG` uses the name of the program as the procedure, also in `STACK`.
- The numbers in the statement view are those of machine instructions, and not in order. The call stack has the number of the current instruction (offset 44 of an entry), so its statement is the last one that starts before it. A line of a `/COPY` member has no statement number in the call stack, but an instruction.
- `VARS` fails with CPF955F. The extension takes the names from the source, from its `/COPY` members (`MEMBER`) and from its files (`FIELDS`), and asks with `DESCRIBE` which ones exist. In CL, a field has `&` and the prefix of `OPNID` in front of its name. COBOL adds `-DDS` to a reserved word. An array comes as its elements.
- A condition with `AND` or `OR` is a syntax error in CL and COBOL (CPF7E15). The extension then checks it.
- `SBREAK` is a syntax error, so `SEP` returns an error with a hint.

### Called programs

`CALLED` runs `DSPPGMREF ... OUTPUT(*OUTFILE)` into `QTEMP` and reads the records: `WHLIB` at 0, `WHPNAM` at 10, `WHFNAM` at 88, `WHLNAM` at 99, `WHRFNM` at 126, `WHOTYP` at 155. A name that starts with `&` or `*` is a variable, so the program isn't known. It takes 30 to 100 ms per program (seen on 7.5), so `IDBG` stops after 5 seconds, and the extension only sends it if it doesn't find a breakpoint otherwise, for up to 4 seconds per session. `FIELDS` uses the same list for the files, and `QUSLFLD` for their fields. A `DCLF` in CL without a command that uses it isn't in the list.

### Bound service programs

`BOUND` reads the list with `QBNLPGMI` and `QBNLSPGM`. For a service program that is bound with `*LIBL`, IBM i returns zero bytes as its library (seen on 7.5). `IDBG` then searches the library list of the debugged job. It leaves out everything in `QSYS`. There can be many service programs, so the extension only sends `BOUND` if it doesn't find the source of a breakpoint, or for a breakpoint in a procedure. They don't have to be in `STRDBG`, and the job doesn't have to use them yet.

## Answers

- `D <id> <fields>`: data line, any number
- `R <id> OK <fields>`: last line of an answer
- `R <id> ERR <message ID> <text>`

If a CL command fails, `QCAPCMD` often returns a message that only says so: CPF0001, CPF0006 or CPF1999. `IDBG` then returns the first diagnostic message before it, for example CPD0032, "Not authorized to command". `QMHRCVPM` receives it from the procedure that has run the command (seen on 7.5).

If another debug session with the same program starts or ends, every API can fail with CPF8E2F, "temporarily unavailable" (seen on 7.5). `IDBG` repeats the call for up to 2 seconds before it returns this error.

## Events

| Event | Fields |
|---|---|
| `E HOST` | version. The host program is running |
| `E READY` | Breakpoints can be set. The held job waits for `GO` |
| `E STOP` | stop reasons (10 flags as passed by IBM i), program, library, type, module, statement line, view (-1 = none), line, message ID, message text, thread, number of the watch (0 = none), number of hits if `IDBG` has checked the hit count of the breakpoint, 1 = the client has to check the condition of the breakpoint, see [Watches](#watches), number of hits if `IDBG` has checked the hit count of the watch |
| `E UNWATCH` | number of a watch that IBM i or `IDBG` has removed, because the variable doesn't exist any more, number of hits if it had a hit count |
| `E ENDED` | The debugged job has ended |
| `E WAITS` | The program runs, but the job waits for the answer to a message (`MSGW`). Comes once, after two checks with one second between them |
| `E SEP` | job that came to the service entry point, `*PGM` or `*SRVPGM`, program. The job waits for `GO` |
| `E LOG` | message ID, text |
| `E CLOSED` | `ENDDBG` and `ENDSRVJOB` are done |

### A stop during a command

IBM i calls the stop handler at any time, also inside of a command that isn't answered yet. The handler reads the next commands, so **the answer of the first one only comes after `GO`**. Never wait for an earlier answer at a stop. The stop doesn't count for the time limit of such a command: `HostClient` holds it at `STOP` and `SEP`, and starts it again after `GO`, `STEP` or `SKIP`.

This is usual for `BREAK` in a running loop: the job comes to the breakpoint before the API has returned, or right before the answer is written. So the handler answers it before it sends `STOP`, if the job has stopped at this breakpoint. A second answer with the same number can follow; ignore it.

### Pause

If a breakpoint calls the stop handler while `QteStopDebuggedJob` runs, IBM i holds the job for ever: no later call releases it (seen on 7.5). That happens in a loop with a hit count or a log point. So `IDBG` answers `PAUSE` at once. If the program has just been at a breakpoint, the next stop becomes the pause, with the seventh flag. That is also a stop that `IDBG` otherwise doesn't report, for example in a deeper call during a step out. `IDBG` only calls the API when there was no stop for half a second. If the stop of the API comes after the program was stopped and continued for another reason, `IDBG` ignores it.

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

### Refused programs

`STRDBG` refuses all programs if one can't be debugged: no authority (CPF1910), not found (CPF1912), or more than 20 programs or service programs (CPD0045). For an active job, `IDBG` removes the program that the message names, sends a `LOG` and tries it again. If the message names none of them, only the first program stays. If the first one is refused, `ATTACH` fails. For a held job, every refused program is an error, because the user can still correct the name. (Seen on 7.5 and 7.6.)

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

If the first `IDBG` still waits for other programs, the extension sends `SEPEND` instead of `QUIT`.

What the system does (seen on 7.5, not documented):

- The attached job stops at the service entry point again, also without a breakpoint. The stop reasons are `0110000000`.
- `SBREAK ... WHEN condition` is accepted, but a job that comes there waits forever and the handler isn't called. So the extension checks the condition after `STOP`.
- A job that is serviced isn't caught again. For its next calls, the extension sets a breakpoint with the condition. After `ENDDBG` and `ENDSRVJOB`, a new service entry point catches it again.
- If the program is compiled again, the service entry point never catches a job any more, and nothing tells that. The view *Service Entry Points* looks at the creation time of the program and sets it again.
- One debug session can wait for several programs: `STRDBG PGM(*NONE)`, and `SBREAK` for a view of each program. `ADDPGM` isn't needed, and it is refused. The handler gets the name of the program, but not which entry it was, so `IDBG` has only one entry of each program. `EntryHosts.ts` starts another `IDBG` for a second one.
- While the handler has a job, other jobs wait at their entry points. Their handler calls come after that one has returned, never inside of it.
- `QteRemoveAllBreakpoints` also removes the service entry point. After a compilation, it can only be set again if the old views are removed with `QteRemoveDebugView` before.
- SSH allows 10 channels per connection, so there can't be more host programs, and Code for IBM i needs some of them, too.
- The job in the parameters of the handler is user, name, number. IBM documents name, user, number.

## Watches

What the system does (seen on 7.5, partly documented):

- `WATCH` must be alone in a command, so the scope is set with a separate `QUAL` before it. `EVAL %LOCALVARS` needs that, too.
- Not more than 128 bytes can be watched. Of a larger array in RPG, `WATCH` without a length only takes the first element. Arrays of C are refused; `WATCH *name : length` works.
- The address is fixed. After the end of a procedure, its storage is used again, and the watch stops the program at any other place. `IDBG` then looks for the procedure in the call stack. If it is gone, `IDBG` removes the watch, sends `UNWATCH` and lets the program run on. A step that is active goes on.
- There are no conditions. The extension checks them after `STOP` and sends `SKIP` if they are not met, which takes about 0.3 seconds. So `IDBG` rules out most changes before (`WCOND`), in 1 to 4 milliseconds. A hit count is checked by `IDBG`, too (`WCOUNT`).
- If another debug session with the same program starts or ends, IBM i can end the debugging of a job that has a watch. The handler isn't called any more, and the job log of the debugged job has CPF1965, see the [FAQ](FAQ.md). While a job with a watch runs, the extension looks for it, after 5 seconds and then less and less often.
- C and C++: if the last statement of a function changes the variable, the stop comes after the return and has no statement (statement line 0). From then on, IBM i only notices a change if something else stops the program at the same moment. A step, a pause or a new `WATCH` don't help. What does is a breakpoint in the function that makes the next change, if it was set after the last stop of a watch. So after each stop of a watch in a C module, `IDBG` sets breakpoints at the first statement of its first 100 functions, or sets those again that were used. The client doesn't know them. If they stop the program 2000 times without a change, `IDBG` removes them until the next stop of a watch, with a `LOG`. RPG and COBOL don't need that.
- A new call of the procedure often gets the same storage. Then the watch stays, but the first value that is set before the first line of the procedure is no stop. CL has no statement of the type 2: there, it is `PGM` in ILE CL and the first statement with code in OPM CL.
- OPM CL has its variables in automatic storage, so they are local. Those of RPG III and OPM COBOL are global.
- OPM RPG: after the program has ended with `LR`, its watch stays, but it notices nothing until the debugger stops in the program again. IBM i uses the storage for something else, and that can stop the program once more, in its caller (seen on 7.5 and 7.6). `IDBG` doesn't report a stop of a global variable of an OPM program that isn't in the call stack.
- After the end of an activation group, the watch of a global variable stays, too, but in the next call the variable is at another place. If it is based on a pointer that isn't set yet, `WATCH` fails (CPF8E17). Then `IDBG` tries it again at the first statement of every procedure of the module and at the line where the watch was set, up to 100 times. If it still fails at that line, there is a `LOG`. These breakpoints replace those of the client that have a condition, because they must stop. `STOP` then tells the client to check the condition, and `IDBG` doesn't count the hit. When the watch is set again, the condition is set again, too.

For the last two, the extension sets a breakpoint with the hit count `< 0` at the call of the program, so `IDBG` lets it go on by itself. At this stop, `IDBG` marks the watches of the program and of all service programs as old. It sets each one again as soon as a procedure of its module runs, because `WATCH` fails with CPF8E25 if none of them is in the call stack. Until then, the first 100 procedures of the module have a breakpoint that the client doesn't know. A procedure with a local variable of the same name is left out: there, `WATCH` would take that one. If the expression itself uses a local variable, for example as an index, only the procedure of its scope will do. If the variable is still at the same place, `WATCH` fails with CPF8E2B, and the old watch stays. The new watch has another number on IBM i, but not for the client.

The breakpoint isn't at the first statement with code, because that can be the head of a loop: then the program would stop at every pass. The statement for the call comes before it, and only once per call (seen on 7.5 and 7.6). It has the type 2 in RPG and ILE COBOL. In CL and OPM, it is line 1 of the statement view, with the type 6. The variables exist there, but local ones get their first values after it.

- C and C++ have no such statement, so the breakpoint is at the first one with code. It has the hit count `= 2000`; then the extension removes it, with a message.
- For `breakOnChange`, the same breakpoint stops the program in the extension, which sets the watches. That takes about 0.4 seconds, so it does that only in the first call. Then the breakpoint gets the hit count `< 0`, and `IDBG` does the rest at this stop: it sets old watches of global variables again as above, and those of local variables (`WKEEP`) in every call, which takes about 4 milliseconds (measured with RPG and C on 7.5). If the procedure has called itself, the variable of the first call stays watched. The extension gets the stop if another thread calls the procedure. In C, the breakpoint above replaces it if all watches are global. If some variables can't be watched, the extension tries it again in every call, in C only 20 times, with a message.
- In C, the first line of `while`, `do` and `for` only stops the program once per call. A loop with `goto` can stop it at every pass.
- OPM CL: from the second call on, a watch that is set at line 1 notices nothing (seen on 7.5 and 7.6). At this stop, the extension sets another breakpoint at the first statement with code, sets the watches there, and removes it again.

For a global variable, the extension uses the main procedure as the scope if it is in the same module and has no local variable with this name.
- The stop handler gets the position in another format than for a breakpoint, and the number of lines isn't set.

`WCOND` has what the condition needs at least. `IDBG` ignores a change only if that is certainly not met. In all other cases, also after an error, it sends `STOP`, and the extension checks the whole condition. So a mistake can only cost time, as long as `IDBG` never rules out what the extension would accept. The checks are in one field with tabs between their parts, and `AND` and `OR` come after the two that they join, for example `EQ`, `COUNT`, `N`, `5`, `IF`, `p->size > 3`, `AND`:

- `EQ`, `NE`, `LT`, `LE`, `GT` or `GE`, a variable, a type and a value: `N` with a number, `T` with a text, `V` with another variable. Numbers are compared digit by digit. With more than 15 digits, `IDBG` is not sure, because they can be equal in the extension. Texts are compared byte by byte in the CCSID of the job, and the shorter one is filled up with blanks. `IDBG` converts a text with another CCSID. It is not sure if the job doesn't have all of its characters, or if there are double-byte ones. A text that is no number is compared as a text, also with a number.
- `SIZE`, a variable with a length, the highest one, and then a comparison as above: a `VARCHAR` in SQL. `IDBG` adds the length to the name (`*SQLP_L2.V_NAME.DAT :s 4`), because there is old data behind it. If the length is higher, nobody has set it yet, and `IDBG` is not sure.
- `IF` and an expression in C: 0 = not met. The debugger refuses to compare an array of characters or a pointer with a text by `==`, but with `<` and `>` it compares the address (seen on 7.5). So the extension sends `*name :s length` with a comparison as above for a text. It does the same for a `decimal`: compared with a whole number, the debugger ignores its decimals, so `3.25 > 3` is not met. Everything else is refused with CPF7E2B (seen on 7.5).

With `AND`, the extension leaves out the parts that `IDBG` can't check. With `OR`, it sends nothing if there is one of them. For SQL, it adds the check of the indicator, but not the one of the watched variable: SQL sets it after the value.

With a hit count, `IDBG` counts the changes that certainly meet the checks. The extension only asks for that (`WCOUNT` with `1`) if it has left out nothing. If `IDBG` is not sure, it doesn't count and sends `STOP` without a number of hits. If the condition is met then, the extension takes the number of hits back with an empty `WCOUNT`, adds this one, and sends `WCOUNT` again.

## Long values

A field of a command has up to 2047 bytes, a line up to 4095. `IDBG` refuses everything longer, also a line that is longer than its input buffer. It never runs a command that is cut off. It also refuses a command with characters that the CCSID of the job doesn't have. A long expression, for example `NAME = '...'`, is sent as `PART`, `PART`, ..., `EVAL`.

A long value has several data lines with the same name. The state is `MORE` in all but the last one. The state of the last one:

| State | |
|---|---|
| empty | The value is complete |
| `NULL` | There is no value, because it is behind a pointer that is not set |
| `CUT` | Only the start of the value is known. The extension doesn't assign it to the variable and doesn't compare it in a condition |

If the text has an own CCSID in ASCII or UTF-8, the last line has two more fields: the CCSID, and the size in bytes (0 = varying). The extension up to 0.4.0 needs them for an assignment, later ones ask with `SIZE`.

An expression can have up to 8000 bytes, all parts together. `IDBG` refuses longer ones, because they damage the debugger of IBM i: a text of 8010 characters works. With 8015 to 8030, the value is assigned, but every `EVAL` after it fails with CPF7E2E until the end of the session. From 8040 on, the assignment fails, too. This is the same in RPG, COBOL and CL. Only the text counts, not blanks in the command.

What the system does (seen on 7.5, partly documented):

- `EVAL` returns at most 1024 characters of a character variable, and 513 of a `UCS2` variable. `IDBG` then asks `ATTR` for its size (in bits) and reads it again with `EVAL name :C size`.
- `UCS2` is returned in the CCSID of the job, and missing characters are 0x1A in ASCII. So `IDBG` reads it in hexadecimal, `EVAL name :X size`, and converts it itself.
- More than 65535 is an error (CPF7E5B). `EVAL %SUBSTR(name 65536 65535) :C 65535` returns the rest, `IDBG` only does that with `ALL`. A length that is too large returns what is behind the variable in storage.
- `:C` returns the storage. If the length is varying, that is the current length in 2 or 4 binary bytes, the value, and then old data.
- Without `:C`, a value with a varying length is padded to its size or to 1024 characters.
- `ATTR` has the class 30 for a fixed length and 42 for a varying one. The size of a varying one includes the bytes of its length.
- Nothing tells whether the length has 2 or 4 bytes. `IDBG` takes the one that fits to the text of the first `EVAL`. If both fit and the text isn't blank, the state is `CUT`.
- The type record of `EVAL` has the class 31 for `UCS2`.
- `GRAPH` variables are returned with 0x0E and 0x0F around them. `IDBG` removes them.
- After an assignment, the name in the result is the whole expression, `NAME = 'ABC'`.

`IDBG` only uses the second value if it starts with the first one.

### CLOB in RPG

`NAME_LEN` counts bytes, and the rest of `NAME_DATA` is old data. The extension reads `NAME_DATA` with `ALL length`, so `IDBG` cuts off the bytes before it converts them. This is also right for characters with several bytes (tested with UTF-8 and CCSID 1399).

## CCSID of the job

A variable without an own CCSID has the characters of the debugged job, and this one can have another CCSID than `IDBG`. The debugger converts nothing. So `IDBG` changes the CCSID of its own job (`CHGJOB`) to that of the debugged one, after `STRDBG` in `ATTACH` and at a stop if it was changed since then. If that one is 65535, it takes the default CCSID of the job. Tested with 37, 500, 1141 and 1399.

The data can have another CCSID than the job. IBM i can't tell that, so the client can send one with `ATTACH` (`"ccsid"` in `launch.json`). Then `IDBG` takes this one and ignores that of the job. `CHGJOB` only accepts EBCDIC: 819, 1200 and 1208 fail with CPF1854. In this case there is a `LOG`, and the CCSID of the job is used. Tested in a job with 37 and data in 1141.

Sources are different: `QteRetrieveViewText` converts them to the CCSID that `IDBG` has at this moment, and missing characters become 0x3F. So `SOURCE` uses the CCSID `IDBG` had at its start, that of the SSH connection. If characters are missing, it tries the one of the debugged job and then 1399, 1388, 1364 and 1371, and takes the text with the fewest missing ones. A listing is only converted once, when its program is added to the debug session, so views are added and registered with the first CCSID, too.

## Arrays

Seen on 7.5:

- RPG has variables of its own that `EVAL` can read: `_QRNU_DSI_<NAME>` is the current occurrence of a data structure with `OCCURS`, `_QRNU_VARDIM_ELEMS_<NAME>` the number of used elements of `DIM(*AUTO)` and `DIM(*VAR)`.
- COBOL returns all elements of `OCCURS ... DEPENDING ON`. The extension finds the counter in the source.
- `EVAL` of an array of data structures inside of another one needs all indexes, `ITEMS(2).SUB(1)`, or it fails with CPF7E2C. A data structure that is no array works without.

## CCSID of a text

`IDBG` converts every text to UTF-8. What the system does (seen on 7.5, not documented):

- `EVAL` returns the bytes of the variable. The type record has their CCSID, 0 = that of the job, 65535 = `CCSID(*HEX)`.
- For the fields of a data structure and a whole array, the CCSID is always 0. `IDBG` reads such a field alone to get it.
- A varying length is filled with 0x40 up to the size of the variable, in every CCSID.

## Assign a text

A text in several parts is checked with `CHECK` first, so that an error doesn't leave a mix of the old and the new text.

`NAME = 'abc'` is enough for most texts. The extension only does more if that doesn't work ([variables.ts](../src/shared/variables.ts)). `SIZE` tells the CCSID: 0 if a blank is that of the job, 1200 for `UCS2`, 65535 for `CCSID(*HEX)`, otherwise that of the variable, for example 1208.

What the system does (seen on 7.5, not documented):

- An empty text, `NAME = ''`, is an error (CPF7E15).
- `NAME = X'C3BC'` writes bytes to the start of the storage. If the length is varying, that is the length: `NAME = X'0000'` clears a text, or `X'00000000'` if the length has 4 bytes. To find out which one it is, the extension changes the first character for a moment, `%SUBSTR(NAME 1 1) = X'..'`, and looks where the storage is different. It sends this together with the command that restores the character, so the program never goes on with the wrong one.
- `%SUBSTR(NAME 1 3) = 'abc'` changes a part, also behind the current length. Of a varying length, not even the size of the variable is checked, and the debugger writes over the next one. So the extension checks it.
- In another CCSID, a literal is converted, but the rest of a fixed length or of a `%SUBSTR` is filled with 0x40. That is an `@` in UTF-8, so the extension adds the blanks.
- Only the first 2048 characters of a literal are converted to another CCSID. The rest becomes 0x40, too.
- A literal only has the characters of the job. All others are assigned in hexadecimal.
- **A long literal in hexadecimal damages the debugger.** With 100 bytes, every other one fails with CPF7E23, sometimes with MCH3601 or MCH0601. Up to 64 bytes worked every time; the extension uses 32.
- `UCS2` with a varying length: `%SUBSTR(NAME 1 3) = 'abc'` writes the length 3 as the first character. In hexadecimal, it is right.
- Many short assignments are fast if they don't wait for each other: 560 with 32 bytes take 0.3 seconds, but 40 ms each if every one waits for the answer before it.
- `CCSID(*HEX)` accepts nothing but literals in hexadecimal (CPF7E10). `TEXT` does that, because only the host program knows the bytes.
- C has no assignment for texts, but numbers can be written to any address: `*(long long *)(name+8) = 0xC1C2C3C4C5C6C7C8LL` for 8 bytes, `*(char *)(name+1) = 0xC1` for one. Without `LL`, the value is wrong.
- A `decimal` in C, also the `DECIMAL` of an SQL routine, can't be assigned: CPF7E2B, or CPF8E03 if the value is a `decimal`, too. But its bytes can: `*((char *)&name+4) = 0x4F`. The value has all digits, `0000012.34`, so the extension knows the size and the decimal positions. It compares the storage with the value before it writes anything.
- A `NUMERIC` of an SQL routine is a `decimal`, too. `SQLP_V_NUM` is its zoned buffer for SQL statements.

## Pointers that are not set

What the system does (seen on 7.5, not documented):

- A single variable that is based on such a pointer is an error: CPF8E17, or CPF8E1E for the elements of an array after the first one.
- A whole data structure or array is no error, but all values are full of `*`. If a value only has asterisks, `IDBG` reads it alone to find out.

## Sources of SQL routines

IBM i formats the source of a procedure, function or trigger before it compiles it. The view *SQL Object Processor Root View* has these lines, and its file is `LIB/QSQDSRC/NAME`, a member that IBM i creates. Seen on 7.5:

- Every statement has its own line, also `THEN`, `ELSE` and the `DO` of a `FOR`. The `DO` of a `WHILE` is missing.
- Comments between statements are gone. Those inside of a statement are kept, but without the end of their line: `SELECT NAME FROM T -- the table WHERE ID = 1;`. A comment with several lines keeps its line ends, so one line of `SOURCE` can have some; the extension replaces them by blanks.
- A line has up to about 150 characters. The rest is in the next one, after 5 blanks. A longer text is cut off, without its second quote.
- In a trigger, a part of the header is missing, and variables have the name of their block: `SQLP_L3 . V_T`.
- The program gets the specific name or a short one, for example `A_PRO00001`. The first line has the full name of the routine.

So the extension compares the file of the user with the view, word by word ([sqlSource.ts](../src/shared/sqlSource.ts)). If less than half of the words are the same, it is another routine. The text of a file is read when its breakpoints are set, or when it is searched at a stop.

`BREAK` in the second line of a long statement takes the first one. The C procedure of a procedure or trigger is `main`.

## Variables of SQL routines

IBM i makes a C program from the source of a procedure, function or trigger. The host program doesn't know about that; the extension does it all ([sqlRoutine.ts](../src/shared/sqlRoutine.ts)).

- Every block is a structure with a pointer: `SQLP_L2` and `SQLP_L2_x` for the first `BEGIN`, the label of a block, the name of a `FOR` loop, or the name of the routine for its parameters.
- The next member after a variable is its indicator, `SQLP_I5`. A negative number means `NULL`.
- A text with a varying length has the members `LEN` and `DAT`.
- Blocks without a label have numbers in the order of the source, `SQLP_L2`, `SQLP_L3`, ... A block without variables has no structure. So the extension finds the block around a line by its position and by the names of its variables.
- A variable that is `NULL` still has a value in storage, so the condition of a breakpoint compares the indicator, too: `SQLP_L2.SQLP_I5 >= 0 && SQLP_L2.V_COUNT == 5`. The extension checks conditions with texts itself.
- SQL sets the indicator after the value. When a watch stops the program, the indicator is still the old one.
- At the first line of a routine, the parameters have no values yet. For the condition of a service entry point, the extension steps to the next line.
- `VARS` only works while the program is stopped. The conditions of breakpoints are needed before, so the extension takes the declarations from the listing view, which always exists.

## Variables of C and C++

`QteDumpModuleVariables` doesn't work for these languages (CPF956E). `IDBG` evaluates `%LOCALVARS` and asks for the attributes of everything that looks like a pointer, because arrays do, too. If a variable has a name the debugger can't read, for example `null`, this fails for the whole block. Then the variables of the procedure without its inner blocks are returned.

Nothing lists the global variables. The extension takes the names from the source and lets `DESCRIBE` decide which of them exist.

C++ functions have other names in the call stack (`next__5OrderFi`) than in the debug data (`Order::next(int)`). `IDBG` compares the class and the name. If two functions still match, only the stop position gets a line.
