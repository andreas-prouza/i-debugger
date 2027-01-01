# i-debugger

Debugger for IBM i in VS Code. It debugs batch jobs (`SBMJOB`) and jobs that are already active, for example a 5250 session (`STRSRVJOB`).

It has breakpoints with conditions, log points, watches that stop when a variable changes, stepping, variables, the call stack, threads, service entry points and debug profiles. You don't need the source on your computer: it is shown from IBM i.

It uses the SSH connection of [Code for IBM i](https://marketplace.visualstudio.com/items?itemName=HalcyonTechLtd.code-for-ibmi). The IBM i Debug Service, its certificates and its ports are not needed.

![A program stopped at a breakpoint, with its variables, watched values and the call stack](images/screenshots/debug.png)

> **Status: preview.** Tried on IBM i 7.5 with ILE programs in RPG, CL, COBOL, C and C++, with embedded SQL in RPG, COBOL and C, with SQL procedures, functions and triggers, and with OPM programs in RPG III, CL and COBOL. Most of it was also tried on 7.6, but not C++, OPM COBOL and SQL triggers. Not tried yet: older releases. Use it on a development system, not in production. Please report what doesn't work as an [issue](https://github.com/andreas-prouza/i-debugger/issues).

## Set up

i-debugger needs its own small program on IBM i, `IDEBUGGER/IDBG`. When you start the first debug session, it offers to install it for you. More about this program, for example how to use another library: [docs/host-program.md](docs/host-program.md).

You need:

- Code for IBM i 3 or later
- the ILE C compiler (5770WDS) and QSYSINC (5770SS1 option 13), only to install the program `IDBG`
- authority to create the library `IDEBUGGER`, or an own library for this program
- `*USE` authority to the commands `STRSRVJOB`, `STRDBG` and `ENDSRVJOB`. IBM i can be set up so that only some users have it
- `*CHANGE` authority to the programs that you debug, or `*USE` authority and the special authority `*SERVICE`. You have it for your own programs, but maybe not for those that somebody else has built. `*ALLOBJ` is not needed
- to debug the job of another user: `*USE` authority to that user profile. Your own jobs don't need it
- programs compiled with `DBGVIEW(*SOURCE)`, or `DBGVIEW(*ALL)` to have [several debug views](#debug-views)

## Use

The i-debugger icon in the activity bar opens a view with your [debug profiles](#debug-profiles) and the [last sessions](#history). The title bar of the profiles has buttons for the commands below. Between them is the list of your [service entry points](#service-entry-points).

![The view with three debug profiles and the history of the last sessions, with buttons to start, edit and delete them](images/screenshots/profiles.png)

**Batch:** run the command *i-debugger: Debug Program in Batch*. Enter the program and the command that starts it.

**A program without a local source**, for example one that somebody else has built: start it in the same way, you only need its name. If no breakpoint is set in it, the program stops at its first statement, and the source from IBM i is shown. Set your breakpoints there and choose *Continue*. The program needs debug data, for example from `DBGVIEW(*SOURCE)`, and IBM i must still have the source, unless the program has a listing view.

**A job that waits for the answer to a message (`MSGW`):** run *i-debugger: Attach to Job* and choose the job. Those that wait are at the top of the list, with the text of their message. i-debugger takes the program from the call stack of the job and stops it at once: you see the line, the callers and the variables. Set breakpoints, answer the message with *i-debugger: Answer Message*, and choose *Continue*. The command shows the possible answers with their meaning. It also works later in the session, and for every other debugged job, but not for a message that is shown on a 5250 screen: answer that one there. If there are several programs in the call stack, choose one; the others are debugged, too, if you have the authority. For jobs of other users, IBM i needs the special authority `*JOBCTL` to show the call stack. Without it, enter the program; the job is stopped at once, too. If the job starts to wait later, during the session, i-debugger tells you after about two seconds, with a button for *Answer Message*. Without that, the program only seems to run.

**5250 session:** run *i-debugger: Attach to Job* and choose the session from the list. You can filter the list by device, user or program. Then choose a program of its call stack, or enter another one, and call the program in the session. Without a breakpoint, it stops at its first statement. The list shows the 5250 sessions and batch jobs of all users, without the jobs of IBM i itself. For any other job, choose *Enter the job name...*; `DSPJOB` shows the name.

**Web service, or a job that starts by itself:** run *i-debugger: Wait for a Program Call (Service Entry Point)*, enter the program and the user profile of the job. The first job that calls the program stops at its first statement. To wait for several programs, or again and again, add them to the view *Service Entry Points*. See [Service entry points](#service-entry-points).

**From the Object Browser of Code for IBM i:** right-click a program and choose *Debug with i-debugger*. The submenu has the same three commands, *Set Service Entry Point* and *Create Debug Profile*, and the program is already filled in. For a service program, you can wait for a call of one of its procedures.

Or use `launch.json`:

```json
{
  "version": "0.2.0",
  "configurations": [
    {
      "type": "i-debugger",
      "request": "launch",
      "name": "Debug ORDERS in batch",
      "program": "MYLIB/ORDERS",
      "command": "CALL PGM(MYLIB/ORDERS) PARM('A')",
      "servicePrograms": ["MYLIB/ORDSRV"]
    },
    {
      "type": "i-debugger",
      "request": "attach",
      "name": "Attach to 5250",
      "job": "${command:pickJob}",
      "program": "MYLIB/ORDERS"
    },
    {
      "type": "i-debugger",
      "request": "attach",
      "name": "Wait for the web service",
      "program": "MYLIB/ORDERWS",
      "serviceEntryPoint": { "user": "WEBUSER", "condition": "ORDERID = 4711 AND STATUS <> 'X'" }
    }
  ]
}
```

- `${command:pickJob}` shows the list of jobs at every start. A fixed name like `123456/MYUSER/QPADEV0001` works too.
- `"stopOnAttach": true` stops an active job as soon as it is debugged, and shows where it is. *Attach to Job* does that for jobs in `MSGW`.
- Set breakpoints in the source member, in the IFS file or in a local copy of the source. The debugger finds the debug view by path, then by module name.
- If the program stops in a source without breakpoints, the debugger looks for the file in the open folders: an IFS file by its name, a member by its name and source file (`qrpglesrc/orders.rpgle`). Folders that start with a dot are skipped. If no file or several files match equally well, it shows the source of IBM i.
- If no breakpoint is set in the program, it stops once at its first statement. `"stopOnEntry": false` in `launch.json`, or *Edit Debug Profile* for a profile, switches this off, and with `true` it also stops there if there are breakpoints. Log points, function breakpoints and `breakOnChange` count as breakpoints, but not those in sources of other programs. A [service entry point](#service-entry-points) always stops at the first statement.
- The local file must be the version that was compiled, otherwise the lines don't match.
- The *Variables* view shows the variables of the procedure and the global ones. Double-click a value to change it. Data structures and arrays can be expanded, also in *Watch* and in the *Debug Console*.
- `DIM` and `OCCURS` both are arrays: `MODS(3)` is the third occurrence of a data structure, and `MNUM(3)` its field. `MNUM` without an index is the field of the current occurrence. If the field is an array, too, enter both indexes: `MTAB(3,2)`. The *Variables* view also shows which occurrence is the current one, and which elements of `DIM(*AUTO)`, `DIM(*VAR)` and `OCCURS ... DEPENDING ON` are not used.
- Programs with embedded SQL: compile them with `DBGVIEW(*SOURCE)`. Otherwise, a stop is shown in the listing. The `SQLCA` is a data structure like any other, and `SQLCODE < 0` works as a condition. In COBOL, fields that the program doesn't use are only there with `COMPILEOPT('OPTION(*UNREF)')`, and `CRTSQLCBLI` only keeps the source view if it compiles from a source member.
- To stop when a variable changes, right-click it in the *Variables* view and choose *Break on Value Change*. See [Watches](#watches).
- Hover over a variable, add it to *Watch*, or type it in the *Debug Console*. `COUNT = 5` in the console changes the value.
- Character variables are shown with up to 65535 characters. A longer one is marked and can't be edited in the *Variables* view. The *Debug Console* and *Copy Value* read all of it. Change a part of it in the *Debug Console*, for example `%SUBSTR(NAME 1 3) = 'ABC'`.
- A text can only have characters of the job's CCSID, unless the variable has an own one, for example `CCSID(*UTF8)` or `UCS2`. Otherwise it is refused with a message. The debugged job can have another CCSID than your SSH connection.
- If the texts have wrong characters because the data has another CCSID than the job, set it in `launch.json` or in a debug profile, for example `"ccsid": 1141`. Then it is also used for new values and conditions. *i-debugger: Change CCSID* changes it during a session. If IBM i refuses it, the *Debug Console* tells you, and the one of the job is used.
- Click an entry of the *Call Stack* to see the variables of that caller. Grey entries have no debug data.
- *Step Out* runs until the caller continues. If no caller has debug data, it shows an error: use *Continue*.
- The program can only change files in production libraries if *Update production files* is on in the connection settings of Code for IBM i (tab *Debugger*). It is off by default, and each system has its own setting. Code for IBM i only shows it there if the IBM i Debug Service is installed. Otherwise, add `"debugUpdateProductionFiles": true` to the connection in `code-for-ibmi.connectionSettings` in `settings.json`. `"updateProductionFiles": true` or `false` in `launch.json`, or *Edit Debug Profile* for a profile, comes before it. If `launch.json` names a `profile`, its value counts if there is none in `launch.json`. If the setting of the connection allows it, the *Debug Console* tells you at the start.
- A batch job is submitted to the job queue `QSYS/QUSRNOMAX`. For another one, change the setting `i-debugger.jobQueue`, or add `"jobQueue": "MYLIB/MYJOBQ"` to `launch.json`.
- Stopping a batch session ends the job. Stopping an attached session leaves the job running.

Details of every session are in the output channel *i-debugger* (log level *Debug*).

### Breakpoints

Right-click the margin of a line to choose the kind of breakpoint:

- **Condition:** for example `COUNT = 5 AND NAME = 'ABC'`. In C and C++, `=`, `<>`, `AND` and `OR` work like `==`, `!=`, `&&` and `||`. In C and C++, a text can be in single or double quotes: `name = 'ABC'`. In CL, the operators can also be `*EQ`, `*GT`, `*AND` and so on. Texts are compared in the order of the CCSID of the job, so in EBCDIC letters come before digits.
- **Hit count:** `10` stops only at the tenth time, `>= 10` from then on, `% 10` every tenth time. With a condition, only the times when it is met count.
- **Log point:** writes a text to the *Debug Console*, and the program goes on. Values are in braces: `COUNT is {COUNT}`. An assignment like `{COUNT = 5}` is not run.

To stop when a procedure is called, enter its name as a function breakpoint in the *Breakpoints* view. If several modules have a procedure with this name, the program stops in each of them. A hit count then counts for each procedure on its own.

Breakpoints also work in the service programs that the program is bound to, and in those that these are bound to. i-debugger finds them itself. If one is bound with `*LIBL`, the library list at the start of the debug session counts.

If a breakpoint isn't in any of these, i-debugger also looks in the programs that they call, and in those that these call, for up to 4 seconds per session. It only finds calls with a fixed name.

Add programs that aren't found to `additionalPrograms`, and service programs to `servicePrograms`. Without that, their breakpoints stay inactive until the debugger stops there for the first time, for example after *Step Into*. Then i-debugger sets them. If the main program has a source with the same name, they are set there until then.

At a breakpoint with a log point, or with a condition that IBM i can't check (for example a text in SQL or C, a `DECIMAL` in SQL, or `AND` in an OPM program), the program stops for a moment each time, and i-debugger lets it go on. That makes a loop with many thousand passes slow. A hit count is much faster, because it is checked on IBM i.

### Debug views

A module can have several debug views, for example the source, the source with its copybooks and the compiler listing. `DBGVIEW(*ALL)` compiles all of them into the program.

To see another one, run *i-debugger: Switch Debug View* while the program is stopped, or click its button in the debug toolbar. It is like F15 in `STRDBG`.

- The choice is for the module of the selected call stack entry, until the session ends. Other modules keep their view.
- `"debugView": "listing"` in `launch.json` is the view that is shown first. It can be `source`, `listing` or a part of the description, for example `copy`.
- To debug code in copybooks and headers, the program needs a view that has them: `DBGVIEW(*COPY)` or `DBGVIEW(*ALL)` in RPG, `OPTION(*SHOWUSR)` together with `DBGVIEW(*SOURCE)` or `DBGVIEW(*ALL)` in C and C++. Then i-debugger opens the copybook at a stop in it. Without such a view, IBM i returns a wrong line, and the *Debug Console* tells you.
- A listing always comes from IBM i. For a source view, the local file is shown if there is one. Choose *(text from IBM i)* to see the text of the view instead, for example with all copybooks in it.
- If the chosen view doesn't have the current position, another view is shown there.
- Breakpoints work in every view. IBM i has one breakpoint per statement: if several views have one at the same statement, i-debugger checks their conditions.

### Watches

- The program stops after the statement that changed the variable, also if another program or an API changed it.
- IBM i watches up to 128 bytes. Of a longer variable, only the first 128 bytes are watched; the *Debug Console* tells you.
- A local variable is watched until its procedure ends. After that, i-debugger removes the watch and tells you.
- A watch can have a condition, for example `TOTAL > 500`: right-click it in the *Breakpoints* view and choose *Edit Condition...*. It has the same form as the `condition` of [service entry points](#service-entry-points), also in C and C++. Most conditions are checked on IBM i, and that is fast. With some, the program waits for a moment at every change, see the [FAQ](docs/FAQ.md#why-is-my-program-so-slow-with-a-watch).
- Don't debug the same program twice at the same time if one of the sessions has a watch. When another debug session with this program starts or ends, IBM i can end the debugging of the job with the watch: the job runs on and doesn't stop any more. i-debugger tells you if the job runs for at least 5 seconds after that. Attach to it to debug it again. Sessions that only have breakpoints are safe, and so are other jobs that run the program without a debugger. With watches in several sessions at the same time, even in different programs, IBM i can also miss a single change, see the [FAQ](docs/FAQ.md#why-does-a-watch-miss-a-change-or-its-hit-count-stop-too-late).
- A watch is gone when the session ends. To have it from the start, add it to `launch.json`, or save a [debug profile](#debug-profiles):

  ```json
  "breakOnChange": ["TOTAL", { "variable": "EXTRA", "procedure": "ADD", "condition": "EXTRA > 5" }]
  ```

  Such a watch is set whenever its procedure is called, on IBM i itself, so that is also fast for a local variable of a procedure that is called often. Without `procedure`, it is a global variable or one of the main procedure. `"hitCondition": "% 10"` only stops at every tenth change.

![The program has stopped because TOTAL has changed, and its new value is more than 500](images/screenshots/watch.png)

### C and C++

- *Globals* has the variables that are defined in the source of the module, not those from its headers. You can use all others in *Watch* and the *Debug Console*.
- Pointers can be expanded to see what they point to. A `char` array or pointer is shown as text.
- A text can be assigned to a `char` array, in the *Debug Console* with double quotes: `item.name = "bolt"`. Escape sequences like `\n`, `\0` and `\x41` work there.

### OPM programs

RPG III, old CL and old COBOL programs can be debugged if they were compiled with `OPTION(*SRCDBG)`. With `OPTION(*LSTDBG)`, a stop is shown in the listing. Embedded SQL in RPG III (`CRTSQLRPG`) only has this one.

- IBM i can't list the variables of these programs, so the *Variables* view has the names that are in the source, in its `/COPY` members and in the files it uses. RPG III leaves out the fields of a file that the program doesn't use.
- The fields of a data structure are listed next to it, not below it. Of one with several occurrences, only the current one can be seen.
- A line of a `/COPY` member is shown at the line before the `/COPY`.
- For conditions with `AND`, `OR` or `NOT`, i-debugger checks the condition itself, because IBM i only accepts one comparison. That is slow in a loop.
- IBM i has no service entry points for them. Use one in an ILE program that calls it, or attach to the job.
- RPG II programs of the System/36 environment (`CRTS36RPG`) have no debug data, so they can't be debugged.

### Pointers

- A pointer is shown with its address, or with `NULL` if it is not set. In RPG, up to 256 characters of the text behind it are shown, too, if there is one.
- In RPG, a variable that is `BASED` on a pointer shows what the pointer points to. If the pointer is not set, its value is `NULL`, too. `P = %ADDR(NAME)` in the *Debug Console* changes a pointer.

### SQL

**Embedded SQL in RPG:** compile with `CRTSQLRPGI ... DBGVIEW(*SOURCE)`. A step runs the whole SQL statement. To step through the RPG code that the precompiler has made of it, choose the listing with *Switch Debug View*. The same is true for COBOL and C. A `SQLTYPE(CLOB:n)` variable is a data structure with the fields `_LEN` and `_DATA`.

**SQL procedures, functions and triggers:** create them with `SET OPTION DBGVIEW = *SOURCE`, and debug the program or service program that IBM i creates.

- Set breakpoints in your own `.sql` file. IBM i formats the source of a routine, so i-debugger compares the statements to find the right lines. A file can have several routines, also of different programs. If you change the file, create the routine again; otherwise, a message tells that the statements are different.
- At a stop, i-debugger searches the `.sql` files of the workspace for the routine. If there is none, the source from IBM i is shown. Its member `QSQDSRC/<name>` in the library of the routine can have breakpoints, too.
- If there are several routines with the same name, give each of them its own name with `SPECIFIC`. Otherwise, they share one source member, and the source can be the wrong one.
- A step runs one SQL statement. To step through the generated C program, choose its listing with *Switch Debug View*.
- A function breakpoint needs the name of the C program: `main` for a procedure or trigger, and for example `MYFUNC_1` for a function.
- *Locals* has the parameters and variables of the SQL source. Everything else in the generated C program is under *SQL Internals*.
- Use the names of the SQL source in *Watch*, in the *Debug Console* and in conditions, for example `V_COUNT = 5`. If several blocks have a variable with the same name, the one of the block around the position is used. For another one, put the name of the block in front of it: `INNER1.V_COUNT`. *Locals* shows these names.
- Texts and numbers can be changed. A `DECIMAL` is not rounded: a value with too many decimal places is refused. Enter `NULL` to set a variable to `NULL`.
- In conditions, `NULL` is not equal to anything, as in SQL. Use `V_NAME IS NULL` or `V_NAME IS NOT NULL`.
- With a condition, a service entry point stops after the first line, because the parameters have no values before.
- A LOB locator, also a `CLOB` variable, only shows a number, not the text.

### Threads

Every thread is in the *Call Stack* with its own position and variables, and can be stepped on its own. When one thread stops, all others wait.

Programs that start threads need a job that allows them. For a batch job, add `"multiThreaded": true` to the configuration.

### Service entry points

A service entry point waits until a job calls a program, and debugs that job. There are two ways to use one.

**In the view *Service Entry Points***, for several programs or for more than one call: choose *+* there, or right-click a program in the *Object Browser* and choose *Debug with i-debugger* > *Set Service Entry Point*. Enter the program and the user profile of the job.

- The checkbox switches an entry on and off. While it is on, it waits without a debug session. When a job calls the program, the session starts by itself, and the job stops at the first statement.
- One job is debugged at a time. When you end the session with *Disconnect*, the job runs on, and the entry waits for the next call. Switch it off if you don't want that. You can do that during the session, too.
- The pencil changes the user profile, the procedure and the condition. For more settings, make a [debug profile](#debug-profiles) and choose it under *Other settings*. The entry then uses its additional programs and service programs, the watched variables, *Break on Value Change*, the debug view, the CCSID and the setting for production files. It doesn't set the breakpoints of the profile: a job can call the program while you debug something else. If you change the profile, the entry waits again with the new settings.
- If you compile the program again, the entry is set again. This can take 15 seconds.
- Up to 50 entries can be on at the same time, but only 5 for the same program, for example for other user profiles: each of these needs its own channel of the SSH connection. So does every debug session, so about 5 caught jobs can be debugged at once.
- The entries belong to the workspace. After a start of VS Code, they are all off. If an entry fails, for example because the connection was lost, it is switched off, and its tooltip tells the reason.

**In a debug configuration**, for one call, with all the other settings of `launch.json`. *i-debugger: Wait for a Program Call (Service Entry Point)* starts one without `launch.json`.

| `serviceEntryPoint` | |
|---|---|
| `user` | Only jobs of this user profile. Default: the user of the connection |
| `procedure` | Default: the main procedure of the program. If i-debugger can't tell which one it is, for example in some RPG programs with `MAIN(...)`, it shows the names to choose from |
| `serviceProgram` | Wait for a procedure of this service program. `procedure` is needed then |
| `condition` | Comparisons, joined with `AND`, `OR` and parentheses: `COUNT = 5 AND NOT (NAME = 'ABC' OR NAME = 'XYZ')`. The operators are `=`, `<>`, `<`, `>`, `<=`, `>=`. A value in quotes is compared as text |

`true` instead of the object uses the defaults. Only one job is debugged; all others run on. With a condition, every job that is checked waits for a moment, and calls that come in during that time are not checked. So don't use a condition for a program that is called many times per second.

Only one session at a time can wait for the same procedure and user profile. IBM i refuses the second one with CPF7102.

### Debug profiles

A profile saves how a session is started (program, command, service programs, ...), the breakpoints, the watched variables and what is set with *Break on Value Change*.

1. Start a debug session as usual, set breakpoints and add variables to *Watch*.
2. Run *i-debugger: Save Debug Profile*, also after the session has ended.
3. Change it with the pencil in the i-debugger view, or with *i-debugger: Edit Debug Profile*.
4. Start it again in the i-debugger view, with *i-debugger: Start Debug Profile*, or choose it in the view *Run and Debug* under *IBM i (i-debugger)*.

- To make a profile without a session, choose *+* in the title bar of the profiles, or right-click a program in the *Object Browser* and choose *Debug with i-debugger* > *Create Debug Profile*. Choose how the session starts, and enter the program and a name. Then the list of *Edit Debug Profile* opens for the other settings. The new profile has no breakpoints. To add some, start it, set them, and save it again with the same name.
- *Edit Debug Profile* lists the settings with their values, for example the program, its command, the job queue and the watched variables. Choose one to change it; it is saved at once. An empty value stands for the default. If you change the program, its call in the command changes, too. A session that is already running keeps its settings.
- To change the breakpoints, start the profile, change them, and save it again with the same name. Or choose *Open settings.json* in the list, also for `breakOnChange`.
- Starting a profile sets its breakpoints and removes those of other profiles. Breakpoints that are in no profile stay.
- VS Code doesn't let extensions fill the *Watch* view. The variables of a profile are shown in the *Variables* view under *Watched*.
- A variable in *Watch* is saved after the program has stopped at least once.
- If you were attached to a job, the profile asks for the job when it starts.
- `"profile": "name"` in `launch.json` sets the breakpoints of the profile and uses its settings for everything that is missing there. With another program in `launch.json`, the command of the profile isn't used. The name can't be a variable of VS Code.
- The profiles are in the setting `i-debugger.profiles` of the workspace. You can also edit them there and share them. If your user settings have a profile with the same name, the one of the workspace is used.

### History

The i-debugger view also has the last 20 debug sessions of the workspace, with their breakpoints and watched variables. Start one again, save it as a debug profile, or remove it. *Clear the History* in the menu of the view removes all of them.

## Questions

The [FAQ](docs/FAQ.md) explains problems that come from IBM i, for example why a job with a watch doesn't stop any more. Bugs that aren't fixed yet are in [open-bugs.md](docs/open-bugs.md).

## Contributing

Bug reports and ideas are welcome as an [issue](https://github.com/andreas-prouza/i-debugger/issues). To work on the code, see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE). This is not a product of IBM. IBM and IBM i are trademarks of IBM Corporation.
