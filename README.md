# i-debugger

Debugger for IBM i in VS Code. It debugs batch jobs (`SBMJOB`) and jobs that are already active, for example a 5250 session (`STRSRVJOB`).

It has breakpoints with conditions, watches that stop when a variable changes, stepping, variables, the call stack, threads, service entry points and debug profiles.

It uses the SSH connection of [Code for IBM i](https://marketplace.visualstudio.com/items?itemName=HalcyonTechLtd.code-for-ibmi). The IBM i Debug Service, its certificates and its ports are not needed.

![A program stopped at a breakpoint, with its variables, watched values and the call stack](images/screenshots/debug.png)

> **Status: preview.** Tried on IBM i 7.5 with ILE programs in RPG, CL, COBOL, C and C++, also with embedded SQL in RPG, and with SQL procedures, functions and triggers. Not tried yet: other releases. Use it on a development system, not in production. Please report what doesn't work as an [issue](https://github.com/andreas-prouza/i-debugger/issues).

## Set up

i-debugger needs its own small program on IBM i, `IDEBUGGER/IDBG`. When you start the first debug session, it offers to install it for you. More about this program, for example how to use another library: [docs/host-program.md](docs/host-program.md).

You need:

- Code for IBM i 3 or later
- the ILE C compiler (5770WDS) and QSYSINC (5770SS1 option 13), only to install the program `IDBG`
- authority to create the library `IDEBUGGER`, or an own library for this program
- `*USE` authority to the user profile of the job you debug, or a profile that may use `STRSRVJOB` anyway
- programs compiled with `DBGVIEW(*SOURCE)`, or `DBGVIEW(*ALL)` to have [several debug views](#debug-views)

## Use

The i-debugger icon in the activity bar opens a view with your [debug profiles](#debug-profiles). Its title bar has buttons for the commands below.

![The view with three debug profiles, with buttons to start and delete them](images/screenshots/profiles.png)

**Batch:** run the command *i-debugger: Debug Program in Batch*. Enter the program and the command that starts it.

**5250 session:** run *i-debugger: Attach to Job*, enter the program and choose the session from the list. You can filter the list by device, user or program. Then set a breakpoint and call the program in the session. The list shows the 5250 sessions and batch jobs of all users, without the jobs of IBM i itself. For any other job, choose *Enter the job name...*; `DSPJOB` shows the name.

**Web service, or a job that starts by itself:** run *i-debugger: Wait for a Program Call (Service Entry Point)*, enter the program and the user profile of the job. The first job that calls the program stops at its first statement. See [Service entry points](#service-entry-points).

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
- Set breakpoints in the source member, in the IFS file or in a local copy of the source. The debugger finds the debug view by path, then by module name.
- If the program stops in a source without breakpoints, the debugger looks for the file in the open folders: an IFS file by its name, a member by its name and source file (`qrpglesrc/orders.rpgle`). Folders that start with a dot are skipped. If no file or several files match equally well, it shows the source of IBM i.
- The local file must be the version that was compiled, otherwise the lines don't match.
- The *Variables* view shows the variables of the procedure and the global ones. Double-click a value to change it. Data structures and arrays can be expanded, also in *Watch* and in the *Debug Console*.
- To stop when a variable changes, right-click it in the *Variables* view and choose *Break on Value Change*. See [Watches](#watches).
- Hover over a variable, add it to *Watch*, or type it in the *Debug Console*. `COUNT = 5` in the console changes the value.
- Character variables are shown with up to 65535 characters. If a value is longer or can't be read completely, it is marked and can't be edited in the *Variables* view. Change a part of it in the *Debug Console*, for example `%SUBSTR(NAME 1 3) = 'ABC'`.
- IBM i accepts up to 8000 characters for an assignment, including the name of the variable. A longer one is refused with a message.
- Click an entry of the *Call Stack* to see the variables of that caller. Grey entries have no debug data.
- *Step Out* runs until the caller continues. It also stops there at a breakpoint whose condition is not met. If no caller has debug data, it shows an error: use *Continue*.
- Breakpoints can have a condition, for example `COUNT = 5 AND NAME = 'ABC'` (right-click the breakpoint). In C and C++, `=`, `<>`, `AND` and `OR` work like `==`, `!=`, `&&` and `||`.
- The program can't change files in production libraries unless `updateProductionFiles` is `true`.
- Stopping a batch session ends the job. Stopping an attached session leaves the job running.

Details of every session are in the output channel *i-debugger* (log level *Debug*).

### Debug views

A module can have several debug views, for example the source, the source with its copybooks and the compiler listing. `DBGVIEW(*ALL)` compiles all of them into the program.

To see another one, run *i-debugger: Switch Debug View* while the program is stopped, or click its button in the debug toolbar. It is like F15 in `STRDBG`.

- The choice is for the module of the selected call stack entry, until the session ends. Other modules keep their view.
- A listing always comes from IBM i. For a source view, the local file is shown if there is one.
- If the chosen view doesn't have the current position, another view is shown there.
- Breakpoints work in every view. IBM i has one breakpoint per statement: if two views have one at the same statement with different conditions, the one that was set last counts.

### Watches

- The program stops after the statement that changed the variable, also if another program or an API changed it.
- IBM i watches up to 128 bytes. Of a longer variable, only the first 128 bytes are watched; the *Debug Console* tells you.
- A local variable is watched until its procedure ends. After that, i-debugger removes the watch and tells you.
- A watch can have a condition, for example `TOTAL > 500`: right-click it in the *Breakpoints* view and choose *Edit Condition...*. It has the same form as the `condition` of [service entry points](#service-entry-points), also in C and C++. The program waits for a moment at every change while i-debugger checks it.
- A watch is gone when the session ends.

![The program has stopped because TOTAL has changed, and its new value is more than 500](images/screenshots/watch.png)

### C and C++

- *Globals* has the variables that are defined in the source of the module, not those from its headers. You can use all others in *Watch* and the *Debug Console*.
- Pointers can be expanded to see what they point to. A `char` array or pointer is shown as text.

### Pointers

- A pointer is shown with its address, or with `NULL` if it is not set.
- In RPG, a variable that is `BASED` on a pointer shows what the pointer points to. If the pointer is not set, its value is `NULL`, too. `P = %ADDR(NAME)` in the *Debug Console* changes a pointer.

### SQL

**Embedded SQL in RPG:** compile with `CRTSQLRPGI ... DBGVIEW(*SOURCE)`. A `SQLTYPE(CLOB:n)` variable is a data structure with the fields `_LEN` and `_DATA`.

**SQL procedures, functions and triggers:** create them with `SET OPTION DBGVIEW = *SOURCE`, and debug the program or service program that IBM i creates.

- *Locals* has the parameters and variables of the SQL source. Everything else in the generated C program is under *SQL Internals*.
- Use the names of the SQL source in *Watch*, in the *Debug Console* and in conditions, for example `V_COUNT = 5`. If several blocks have a variable with the same name, put the name of the block in front of it: `INNER1.V_COUNT`. *Locals* shows these names.
- Numbers can be changed. Enter `NULL` to set a variable to `NULL`. Texts can't be changed.
- The condition of a breakpoint can only compare numbers. A watch can compare texts, too.
- The condition of a service entry point isn't checked, because the parameters have no values yet at the first line.
- A LOB locator, also a `CLOB` variable, only shows a number, not the text.

### Threads

Every thread is in the *Call Stack* with its own position and variables, and can be stepped on its own. When one thread stops, all others wait.

Programs that start threads need a job that allows them. For a batch job, add `"multiThreaded": true` to the configuration.

### Service entry points

| `serviceEntryPoint` | |
|---|---|
| `user` | Only jobs of this user profile. Default: the user of the connection |
| `procedure` | Default: the main procedure of the program. If i-debugger can't tell which one it is, it shows the names to choose from |
| `serviceProgram` | Wait for a procedure of this service program. `procedure` is needed then |
| `condition` | Comparisons, joined with `AND`, `OR` and parentheses: `COUNT = 5 AND (NAME = 'ABC' OR NAME = 'XYZ')`. The operators are `=`, `<>`, `<`, `>`, `<=`, `>=`. `NOT` is not possible. A value in quotes is compared as text |

`true` instead of the object uses the defaults. Only one job is debugged; all others run on. With a condition, every job that is checked waits for a moment, and calls that come in during that time are not checked. So don't use a condition for a program that is called many times per second.

### Debug profiles

A profile saves how a session is started (program, command, service programs, ...), the breakpoints and the watched variables.

1. Start a debug session as usual, set breakpoints and add variables to *Watch*.
2. Run *i-debugger: Save Debug Profile*, also after the session has ended.
3. Start it again in the i-debugger view, with *i-debugger: Start Debug Profile*, or choose it in the view *Run and Debug* under *IBM i (i-debugger)*.

- Starting a profile sets its breakpoints and removes those of other profiles. Breakpoints that are in no profile stay.
- VS Code doesn't let extensions fill the *Watch* view. The variables of a profile are shown in the *Variables* view under *Watched*.
- A variable in *Watch* is saved after the program has stopped at least once.
- If you were attached to a job, the profile asks for the job when it starts.
- The profiles are in the setting `i-debugger.profiles` of the workspace. You can edit them there and share them. If your user settings have a profile with the same name, the one of the workspace is used.

## Contributing

Bug reports and ideas are welcome as an [issue](https://github.com/andreas-prouza/i-debugger/issues). To work on the code, see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE). This is not a product of IBM. IBM and IBM i are trademarks of IBM Corporation.
