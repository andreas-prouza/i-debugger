# Changelog

## [0.4.0]

The host program on IBM i needs an update; the extension offers it.

- Debug views: *Switch Debug View* shows the stopped module in another view, for example the listing instead of the source. Breakpoints work in all of them
- Long character variables, for example `CHAR(3000)`, are shown completely and can be changed. Before, the end was missing without a message. A new value can have up to about 8000 characters
- `UCS2` variables with a fixed length are shown completely, too
- Text with an own CCSID, for example `CCSID(*UTF8)`, is readable and can be changed with all its characters
- *Watch*, hover and the *Debug Console*: data structures, arrays and pointers can be expanded. Data structures inside of an array element are entries of their own
- SQL procedures, functions and triggers: *Locals* only has the variables of the SQL source, with their names and with `NULL`. `V_COUNT` works in *Watch*, in conditions and in the *Debug Console*. The variables of the generated C program are under *SQL Internals*
- A pointer that is not set is shown as `NULL`, and so is everything that is based on it. Before, it was an error, or a data structure full of `*`
- A value that can't be read completely is marked and can't be edited in the *Variables* view, because the rest would be lost
- C and C++: a `char` array is shown with up to 65535 characters instead of 256
- Fixed: breakpoints in a source that was shown from IBM i in an earlier session could be set in another program
- Fixed: if a breakpoint could not be removed, it was forgotten and the program still stopped there. Now there is a message, and i-debugger tries it again the next time

## [0.3.0]

The host program on IBM i needs an update; the extension offers it.

- Watches: right-click a variable and choose *Break on Value Change* to stop the program when it changes. A watch can have a condition, for example `TOTAL > 500`
- C and C++: the *Variables* view shows local and global variables, arrays, structures, texts and what pointers point to
- Conditions of service entry points can have `AND`, `OR` and parentheses. In C and C++, `AND` and `OR` also work in the conditions of breakpoints
- Jobs with several threads: each thread has its own call stack, variables and steps. `"multiThreaded": true` submits a batch job that may start threads
- Fixed: member functions of C++ had no source line in the call stack
- Fixed: *Continue* after a breakpoint inside of a called procedure stopped again at the end of the last *Step Over*
- Fixed: after an error while the variables were read, they were missing until the end of the session
- Fixed: `NOT` in the condition of a service entry point was accepted, but never worked. Now there is a message

## [0.2.0] - 2026-12-25

First version in the Marketplace. The host program on IBM i needs an update; the extension offers it.

- The extension installs and updates its host program on IBM i by itself, after you agree. The command *Install Host Program on IBM i* does it at any time
- Debug profiles save the start of a session, its breakpoints and the watched variables
- An own view in the activity bar with the debug profiles and the commands to start a session
- *Variables* view with local and global variables, data structures and arrays. Values can be changed there
- Call stack, with the variables of every caller
- Step out
- Breakpoints with a condition. In C and C++ programs, `=` and `<>` compare like `==` and `!=`; `=` doesn't change the variable
- Service entry points: debug the first job that calls a program, for a user profile and with a condition
- CL, COBOL and C programs were tried on a real IBM i. The variables of C programs can't be listed, but *Watch* works
- *Pause* shows the position and allows stepping
- Stepping into an RPG program doesn't stop in its generated startup code any more
- *Watch* no longer changes a variable if the expression contains `=`
- Fixed: if the SSH connection was lost while a program was stopped, the job stayed stopped and the host program never ended
- Stepping into a source opens the local file, also without a breakpoint in it
- *Attach to Job* shows a list of the active jobs; in `launch.json`, use `"job": "${command:pickJob}"`
- Fixed: attaching failed with CPF1992, because the host program ran in a job that allows threads
- Fixed: variables could not be read or changed on a real IBM i
- Sources that are shown from IBM i have syntax highlighting. This needs the new host program
- Fixed: a source that was changed after the compilation could not be shown (CPF9597). It is shown now, with a warning in the *Debug Console*
- Values are shown without trailing blanks
- `try.sh` ends the submitted job if attaching fails
- `build.sh` checks the needed headers first and shows the compiler messages if the build fails

## [0.1.0]

First prototype, tested against a simulated IBM i only.

- Debug a program in a submitted batch job
- Attach to an active job, for example a 5250 session
- Breakpoints, continue, step over, step into, pause
- Show and change variables with *Watch*, hover and the *Debug Console*
