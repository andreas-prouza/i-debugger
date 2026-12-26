# i-debugger

Debugger for IBM i in VS Code. It debugs batch jobs (`SBMJOB`) and jobs that are already active, for example a 5250 session (`STRSRVJOB`).

It has breakpoints with conditions, stepping, variables, the call stack, service entry points and debug profiles.

It uses the SSH connection of [Code for IBM i](https://marketplace.visualstudio.com/items?itemName=HalcyonTechLtd.code-for-ibmi). The IBM i Debug Service, its certificates and its ports are not needed.

> **Status: preview.** Tried on IBM i 7.5 with ILE programs in RPG, CL, COBOL and C. Not tried yet: other releases and programs with embedded SQL. Use it on a development system, not in production. Please report what doesn't work as an [issue](https://github.com/andreas-prouza/i-debugger/issues).

## Set up

You need:

- Code for IBM i 3 or later
- the ILE C compiler (5770WDS) and QSYSINC (5770SS1 option 13), only to install the host program
- authority to create the library `IDEBUGGER`, or an own library for the host program (setting `i-debugger.hostLibrary`)
- `*USE` authority to the user profile of the job you debug, or a profile that may use `STRSRVJOB` anyway
- programs compiled with `DBGVIEW(*SOURCE)`

### 1. Install the extension

In VS Code: open *Extensions*, search for `i-debugger` and choose *Install*. For a VSIX file: *Extensions* > `...` > *Install from VSIX...*

### 2. Install the host program

There is nothing to do on IBM i. When you start the first debug session, i-debugger checks if its program `IDEBUGGER/IDBG` is there. If not, it asks and then copies the source to IBM i, compiles it and removes the copied files. It asks again when a new version of the extension needs a new host program.

- For another library, change the setting `i-debugger.hostLibrary` first.
- *i-debugger: Install Host Program on IBM i* does the same at any time.
- An update replaces the program for everybody who uses this library. Debug sessions that are active at that time will fail.

### Without VS Code

The host program can also be built and tried in an SSH session. Copy the folder `host` to the IFS:

```sh
sh build.sh                    # creates IDEBUGGER/IDBG, or: sh build.sh MYLIB
sh try.sh MYLIB/MYPGM 25       # submits the program and lists what works with a breakpoint at line 25
```

The program must run without parameters. If a result is NO:

| Result | Reason |
|---|---|
| 1. The host program runs over SSH | See the messages above the result, for example a missing library |
| 2. It is attached to the job | Usually authority: `STRSRVJOB` or the program |
| 3. The system reports the released job (`*RLSJOB`) | The program starts before breakpoints are set |
| 4. The breakpoint is set | `DBGVIEW` is missing, or there is no code after that line |
| 5. The stop handler is called while the host program waits | Please open an issue |
| 6. Stepping works | See the message of answer 5 |

## Use

The i-debugger icon in the activity bar opens a view with your [debug profiles](#debug-profiles). Its title bar has buttons for the commands below.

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
      "serviceEntryPoint": { "user": "WEBUSER", "condition": "ORDERID = 4711" }
    }
  ]
}
```

- `${command:pickJob}` shows the list of jobs at every start. A fixed name like `123456/MYUSER/QPADEV0001` works too.
- Set breakpoints in the source member, in the IFS file or in a local copy of the source. The debugger finds the debug view by path, then by module name.
- If the program stops in a source without breakpoints, the debugger looks for the file in the open folders: an IFS file by its name, a member by its name and source file (`qrpglesrc/orders.rpgle`). Folders that start with a dot are skipped. If no file or several files match equally well, it shows the source of IBM i.
- The local file must be the version that was compiled, otherwise the lines don't match.
- The *Variables* view shows the variables of the procedure and the global ones. Double-click a value to change it. Data structures and arrays can be expanded.
- Hover over a variable, add it to *Watch*, or type it in the *Debug Console*. `COUNT = 5` in the console changes the value.
- Click an entry of the *Call Stack* to see the variables of that caller. Grey entries have no debug data.
- *Step Out* runs until the caller continues. It also stops there at a breakpoint whose condition is not met. If no caller has debug data, it shows an error: use *Continue*.
- Breakpoints can have a condition, for example `COUNT = 5` or `NAME = 'ABC'` (right-click the breakpoint). In C and C++, `=` and `<>` work like `==` and `!=`.
- The program can't change files in production libraries unless `updateProductionFiles` is `true`.
- Stopping a batch session ends the job. Stopping an attached session leaves the job running.

Details of every session are in the output channel *i-debugger* (log level *Debug*).

### Service entry points

| `serviceEntryPoint` | |
|---|---|
| `user` | Only jobs of this user profile. Default: the user of the connection |
| `procedure` | Default: the main procedure of the program. If i-debugger can't tell which one it is, it shows the names to choose from |
| `serviceProgram` | Wait for a procedure of this service program. `procedure` is needed then |
| `condition` | One comparison: `COUNT = 5`, `NAME <> 'ABC'`. The operators are `=`, `<>`, `<`, `>`, `<=`, `>=`. A value in quotes is compared as text |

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

## Not there yet

- Watch breakpoints: stop when a variable changes
- The list of variables for C and C++; *Watch* and the *Debug Console* work
- Conditions of service entry points with `AND` and `OR`
- Jobs with several threads

## Development

```sh
make                     # list of all targets
make test                # needs a C compiler; runs the host program against a simulated IBM i
make install             # builds the VSIX and installs it in VS Code
make deploy HOST=myibmi  # copies the host program to IBM i and builds it
```

Put `HOST`, `LIB` and `DIR` into a file `local.mk` to set them once. Without `make`, use the scripts in `package.json`.

- [docs/protocol.md](docs/protocol.md): lines between the extension and the host program
- [CLAUDE.md](CLAUDE.md): architecture and rules

New version: raise `version` in `package.json`, give the changes in the changelog a version and a date, then run `make publish`. It needs a [Marketplace token](https://code.visualstudio.com/api/working-with-extensions/publishing-extension).

## License

[MIT](LICENSE). This is not a product of IBM. IBM and IBM i are trademarks of IBM Corporation.
