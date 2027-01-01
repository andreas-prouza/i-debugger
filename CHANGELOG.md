# Changelog

## [0.9.0]

The host program on IBM i needs an update; the extension offers it.

New:

- View *Service Entry Points*: a list of programs that wait for a call. Switch each one on and off with its checkbox. When a job calls the program, the debug session starts by itself, and after it, the entry waits for the next call. *Set Service Entry Point* in the *Object Browser* of Code for IBM i adds a program. A program that is compiled again is set again. Up to 50 entries can wait at the same time, over one channel of the SSH connection
- *Create Debug Profile*: make a debug profile without a session before. Choose how it starts, and enter the program and a name; then the list of *Edit Debug Profile* opens for the other settings. Also in the *Object Browser* of Code for IBM i
- *Answer Message*: answer the message that the debugged job waits for, without `WRKMSG`. It shows the possible answers with their meaning. After *Attach to Job*, there is a button for it if the job waits
- `"profile": "name"` in `launch.json` now also uses the settings of the profile for everything that is missing there, and not only its breakpoints. So `"program"` isn't needed there any more. **Check your `launch.json` if you use `profile`:** for example, `updateProductionFiles` of the profile now counts, too
- An entry of *Service Entry Points* can use the settings of a debug profile, for example more programs, watched variables and *Break on Value Change*: the pencil, then *Other settings*
- If the source of a program was deleted or you have no authority to it (CPF9598, CPF9565), the listing is shown, if the program has one. Before, you had to choose it with *Switch Debug View*
- If only a part of the source can't be read, for example a deleted copybook, the rest is shown. Before, there was only an error
- i-debugger tells you when the debugged job waits for the answer to a message, for example after an error in the program. The message has a button for *Answer Message*
- `breakOnChange` is about 100 times faster for local variables: 4 milliseconds for each call of their procedure instead of 0.4 seconds
- Watches with a condition are about 100 times faster: a change that doesn't meet it takes 1 to 4 milliseconds instead of 0.3 seconds, because it is checked on IBM i, also together with a hit count. A few comparisons are still as slow as before, see the [FAQ](docs/FAQ.md#why-is-my-program-so-slow-with-a-watch)

Fixed:

- *Restart* ended the job if you had attached to it, for example a 5250 session or the job of a web service. It now runs on, and only the debug session starts again
- The list of debug profiles and the history show the service program if a session waits for one of its procedures. Before, they showed nothing
- C: in a condition, `<` and `>` compared the address of a text and not the text, for example `name > "ABC"`
- C: in a condition, the decimals of a `decimal` were ignored if it was compared with a whole number: `price > 3` was not met by 3.25. IBM i does that. With decimals, for example `price > 2.5`, a breakpoint was refused (CPF7E2B). The same for a `DECIMAL` in an SQL routine. In breakpoints, and for later calls of a job at a service entry point, such comparisons are now checked outside of IBM i, which takes longer
- SQL routines: a text with its own CCSID, for example `VARCHAR(20) CCSID 1208`, was shown with wrong characters, and a new value was stored with wrong ones. Conditions with such a text were not met
- RPG with `MAIN(...)`: if the module also has a procedure with the name of the module, i-debugger took that one for the main procedure. It now reads the name in the source
- OPM RPG: after a program with a watch had ended with `LR`, the debug session could stop once more in its caller
- `<` and `>` in a condition took two texts for equal if one of them goes on after a blank: `CITY > 'New'` was not met by `New York`

## [0.8.0]

Changed:

- `updateProductionFiles` has a default for each system: if it is not set in `launch.json` or in the debug profile, *Update production files* in the connection settings of Code for IBM i counts ([issue 2](https://github.com/andreas-prouza/i-debugger/issues/2)). **If this is on, your programs can now change files in production libraries, also with the profiles you already have, and even if you chose *No* there: until now, that was not saved.** The *Debug Console* tells you at the start. To prevent it, set `"updateProductionFiles": false` in `launch.json`, or choose *No* again with *Edit Debug Profile*
- *Edit Debug Profile*: *Change files in production libraries* has the choices *As in the connection settings of Code for IBM i*, *Yes* and *No*

## [0.7.0]

The host program on IBM i needs an update; the extension offers it.

New:

- *Attach to Job* finds the program by itself: choose the job, and i-debugger takes the program from its call stack. If there are several, or if the job doesn't wait for an answer, you choose one from a list. The other programs and service programs of the call stack are debugged, too: 20 of each at most, the last called ones
- Jobs that wait for the answer to a message (`MSGW`) are at the top of the list, with the text of the message. Such a job is stopped at once, so you see the line, the call stack and the variables before you answer. The list doesn't wait longer than 2 seconds for these texts
- `"stopOnAttach": true` in `launch.json` does the same for any active job

Changed:

- *Attach to Job* asks for the job first, then for the program
- If one of the additional programs or service programs can't be debugged, for example because you have no authority to it, *attach* leaves it out and tells you in the *Debug Console*. Before, the session didn't start. For a new batch job, it is still an error

Fixed:

- *Break on Value Change* and `breakOnChange` made a program extremely slow if its first statement is a loop, for example `DOW` directly after the declarations: the program stopped there at every pass. Why a loop still runs slower with a watch than without one is in the [FAQ](docs/FAQ.md)
- *Pause* could stay without an answer until *Continue*, if the program was at a breakpoint that i-debugger doesn't show, for example in such a loop
- `breakOnChange` with a local variable: the first value in a later call of the program could be reported as a change
- C and C++: `breakOnChange` with a variable that can't be watched, for example because its name is wrong, made a program very slow if the function is called often

## [0.6.0]

The host program on IBM i needs an update; the extension offers it.

New:

- Debug a program without its source: if no breakpoint is set in the program, it stops at its first statement and the source from IBM i is shown. Set your breakpoints there, as with `STRDBG`. This works for batch jobs, and after *Attach to Job* for the next call of the program. Before, the program just ran to its end
- `"stopOnEntry"` in `launch.json`: `true` always stops at the first statement, `false` never
- Embedded SQL in RPG, COBOL and C: a step runs the whole SQL statement. Before, you had to step 2 to 6 times, because the precompiler makes several statements of it. To see them, choose the listing with *Switch Debug View*; a step there still runs only one of them
- *Edit Debug Profile*, the pencil in the *Profiles* view: change the name, program, command, job queue and the other settings of a debug profile. Before, this was only possible in `settings.json`

Fixed:

- RPG programs with a `MAIN(...)` procedure and several modules: a service entry point without `procedure` could wait for the wrong procedure, and `breakOnChange` without `procedure` did nothing. i-debugger now asks IBM i for the module where the program starts
- The documentation named too little authority for the programs that you debug: `*USE` is not enough. IBM i needs `*CHANGE`, or `*USE` and the special authority `*SERVICE`

## [0.5.1]

The host program on IBM i needs an update; the extension offers it.

New:

- *Break on Value Change*: IBM i can end the debugging of a job if another debug session with the same program starts or ends. The *Debug Console* now tells you, if the job runs on for at least 5 seconds
- The source of an SQL routine from IBM i is opened as SQL, for example `MYPROC.sql`. Before, it was colored as C
- A second session that waits for the same service entry point tells why it can't (CPF7102)
- If the source member of an SQL routine was changed, the message explains that several routines with the same name share it

Fixed:

- SQL: a breakpoint on a `WHILE` stopped twice in the first pass, and not in the later ones. It now stops once in each pass, also with a condition, a hit count or a log point
- C, C++ and RPG: a breakpoint at a condition over several lines, at `ENDFOR` or at `ENDDO` stopped several times in one pass. The same for a step
- SQL: after a breakpoint behind a loop with a name, the line before was shown
- C and C++: *Break on Value Change* only stopped once if the last statement of a function changed the variable
- The host program ended if the first breakpoint of a module was set in its statement view
- No session could be started if the environment variable `QIBM_MULTI_THREADED` is `Y` on IBM i, for example for the whole system (CPF1992)

## [0.5.0]

The host program on IBM i needs an update; the extension offers it.

Breakpoints and watches:

- Log points write a text with values to the *Debug Console*, for example `COUNT is {COUNT}`, and the program goes on
- Hit counts for breakpoints and *Break on Value Change*, for example `10`, `>= 10` or `% 10`
- Breakpoints also work in service programs that aren't in the debug configuration, if the program is bound to them. i-debugger finds them itself, also in the library list
- Hit counts are checked on IBM i. Before, every pass cost a round trip over SSH
- SQL routines: `IS NULL` and `IS NOT NULL` in the conditions of breakpoints, watches and service entry points
- Function breakpoints: enter the name of a procedure in the *Breakpoints* view. If several modules have a procedure with this name, the program stops in each of them
- `NOT` in the conditions of service entry points and watches, and `==`, `!=`, `&&`, `||` as in C
- `"breakOnChange"` in `launch.json` and in debug profiles: variables that stop the program when they change, from the start on, also with a condition and a hit count. If several modules have the procedure, it works in all of them
- C and C++: `->` in the conditions of watches and service entry points
- C and C++: texts in the conditions of breakpoints, for example `NAME = 'ABC'`
- CL: `*EQ`, `*GT`, `*AND` and the other operators of CL in conditions
- OPM programs: `AND`, `OR` and `NOT` in the conditions of breakpoints
- Breakpoints also work in programs that are called with a fixed name, without `additionalPrograms`. i-debugger finds them itself
- Hit counts of *Break on Value Change* are checked on IBM i, too: 1000 changes take less than a second

Debug views and sessions:

- *Debug with i-debugger* in the context menu of programs and service programs in the *Object Browser* of Code for IBM i
- *Change CCSID* changes the CCSID of the texts during a session. A debug profile saves it
- `"debugView"` in `launch.json`, for example `"listing"`: the debug view that is shown first
- `"ccsid"` in `launch.json` and in debug profiles, for example `1141`: for programs with data in another CCSID than that of the job. Without it, the CCSID of the job is used
- *Switch Debug View* can also show the text of a source view from IBM i if there is a local file, for example with its copybooks expanded
- History: the last debug sessions of the workspace, in the i-debugger view. Start them again, or save them as a debug profile
- Debug profiles save all kinds of breakpoints and *Break on Value Change*
- The extension also offers the update of a host program that has the right version but was built from other sources

Variables:

- A text can be cleared, and a new value can have any length. Before, about 8000 characters were the limit
- Texts with more than 65535 characters: the *Debug Console* and *Copy Value* read all of them
- `UCS2` variables with a varying length are shown completely, and with all characters
- RPG: the text behind a pointer is shown next to its address
- C and C++: a text can be assigned to a `char` array
- Suggestions for the names of variables in the *Debug Console*
- `OCCURS`: the current occurrence is marked. `DIM(*AUTO)`, `DIM(*VAR)` and `OCCURS ... DEPENDING ON`: the elements that are not used are marked
- An array of data structures inside of another one is shown by its elements, `SUB(1)`, `SUB(2)`, ..., not by its fields
- RPG: hover on indicators, for example `*IN50` and `*INLR`
- Large `SQLTYPE(CLOB:n)` variables are only marked as cut off if their text really is

SQL procedures, functions and triggers:

- Texts and `DECIMAL` numbers can be changed. The same for `decimal` in C
- Conditions of breakpoints can compare texts. `NULL` is not equal to anything there, as in SQL
- The condition of a service entry point is checked
- If several blocks have a variable with the same name, the position in the source tells which one is meant
- Breakpoints and stops in your own `.sql` file, although IBM i formats the source of a routine. A file can have several routines. The source member of IBM i, for example `MYLIB/QSQDSRC/MYPROC`, works too
- One step per SQL statement. Before, a step only ran one statement of the generated C program, so one line often needed 10 to 30 steps

OPM programs (RPG III, CL and COBOL):

- A stop is shown in the source, also for the callers. The *Variables* view, *Watch*, the *Debug Console*, *Break on Value Change*, function breakpoints and *Step Out* work. Compile the program with `OPTION(*SRCDBG)` or `OPTION(*LSTDBG)`
- The *Variables* view also has the names of `/COPY` members and the fields of the files

Fixed:

- If a session can't start, the message tells the reason, for example "Not authorized to command STRSRVJOB" or "Program ... in library ... cannot be accessed". Before, it was only "Errors occurred on command"
- A condition of more than about 16000 characters is refused at once. Before, no breakpoint could be set for a minute
- If you have no authority to the library of the host program, a message says so. Before, i-debugger offered to install the program, and that failed
- Conditions that i-debugger checks itself are faster if they have the same variable several times, for example `V_ID = 1 OR V_ID = 2`
- Messages about a breakpoint show its line in your file, not that of the debug view, for example with a copybook in it
- `breakOnChange` without a procedure did nothing if `additionalPrograms` had a program with its own main procedure
- *Pause* in a loop that always passes a breakpoint, for example a log point, could hold the job for ever
- *Pause* during a *Step Out* of a procedure that calls itself. And it doesn't fail any more if another session with the same program starts or ends at that moment
- If a bound service program had a source with the same name as one of the program, but in another folder, its breakpoints were set in the wrong one. The same for a program that is only called: they move to the right one at the first stop in it
- A breakpoint in a file could be set in another one that only has a different extension, for example in `order.c` instead of `order.h`
- Function breakpoints and service entry points ignored statements that only call something, for example `CALL`, `EXSR` or `one();` in RPG, or `PERFORM` in COBOL, and stopped at a later one. *Step Out* didn't stop at such a statement either. A program that only has calls wasn't found by its name
- If the debugged job had another CCSID than the SSH connection, texts were shown with wrong characters, and a new value was stored with wrong ones without a message. The same for conditions
- A source from IBM i has all its characters, also if the CCSID of the job doesn't have them, for example Japanese or Cyrillic ones
- *Break on Value Change* and `breakOnChange` for a global variable: if the program runs in its own activation group, for example `ACTGRP(*NEW)`, only its first call was watched. The same for the service programs it uses. If the variable is based on a pointer that isn't set yet at the start of the call, it is watched from the place where you have set the watch. A breakpoint with a condition at the start of a procedure could also prevent it
- *Break on Value Change* for an array element with a variable index, for example `ARR(IDX)`, could move to another element after a stop at the first statement of another procedure
- A variable of `breakOnChange` lost its condition if you also chose *Break on Value Change* for it and removed that again
- C and C++: escape sequences like `\n`, `\0` and `\x41` in a new text for a `char` array were stored as normal letters
- Conditions with `==`, `!=`, `&&` and `||` also work in RPG, and `NOT` in C and C++
- Service entry points: a condition that IBM i doesn't accept for a breakpoint was only checked at the first call of a job
- Hover on a name with `#`, `@`, `$` or `§` could show the value of another variable, for example `CUST` instead of `CUST#`
- ILE CL: *Break on Value Change* also stopped at `PGM` when the program was called again, because of the initial value of the variable
- CL and COBOL: no value was shown on hover for names like `&COUNT` or `CUST-NAME`
- A stop in a C header was shown at a wrong line of the main source, and a stop in an RPG copybook always at its `/include`. Now the header or copybook is shown, if the program has a debug view with it. The *Variables* view, watches and expressions could also use the variables of another procedure there
- Function breakpoints, `breakOnChange` and service entry points for a procedure in a copybook or header could be set in another procedure
- If the program has no debug view with the lines of a copybook or header, a message tells that the shown line is wrong, and which compile option helps
- C and C++: a breakpoint on the first line of a function, for example `int main(void)`, could stop in a header
- Copybooks that the compiler returns with a path like `/QSYS.LIB/MYLIB.LIB/H.FILE/CALC.MBR` were not found
- RPG: the fields of a data structure without a name (`dcl-ds *n`) were missing in the *Variables* view. There was an empty entry instead
- Programs with SQL that only have the temporary source of the SQL precompiler: a breakpoint could be set at a wrong line. Now a message tells which compile option helps. And a stop is shown in the listing, because IBM i has deleted that source
- Names with `#`: a breakpoint in the member `ORD#2` could be set in `ORD#1`, and breakpoints in a local folder with a `#` in its name were never set
- A breakpoint was lost if the program stopped while its source was searched, and the stop took longer than a minute
- After an error, the files of a source view and the variables of an SQL routine are read again. Before, they were missing until the end of the session
- The host program could write into released memory if the program stopped while a debug view was loaded
- A breakpoint in a program that isn't in the debug configuration stayed inactive, also after the program had stopped there. Now it is set at the first stop in it, for example after *Step Into*
- Characters that the CCSID of the job doesn't have were replaced by others without a message when a value was assigned. Now there is a message, and `UCS2` variables accept them
- More than 2048 characters for a variable with an own CCSID, for example `CCSID(*UTF8)`: the rest was filled with `@`. The same for `%SUBSTR` with a short text
- `GRAPH` variables were shown with control characters
- A variable with `CCSID(*HEX)` and a fixed length could not be changed
- SQL: at *Break on Value Change*, a variable that was `NULL` before was still shown as `NULL`
- The entry of the *Call Stack* stays selected after *Switch Debug View*
- Breakpoints in a source from IBM i that were set in earlier sessions could hide each other. Now they are shown in the new session
- *Step Out* doesn't stop at a breakpoint whose condition is not met
- A breakpoint that was set in a running loop had no answer until the program went on, and no other breakpoint could be changed before that
- A long text with a character that the job doesn't have was assigned up to this character. Now the variable keeps its old value
- A large CLOB was shown with old data behind its end, also in the *Debug Console* and with *Copy Value*
- A varying text with `CCSID(*HEX)` could not be changed
- A long new value for a varying `UCS2` variable took several seconds
- Two sessions at the same time with the same source from IBM i could hide the breakpoints of each other
- If another session with the same program started or ended, a breakpoint, a new value, the list of threads, or the start or end of a session could fail with CPF8E2F. Now i-debugger tries it again for up to 2 seconds
- A varying text whose length has 4 bytes: assigning to a `%SUBSTR` that ended up to 2 characters behind the variable wasn't refused
- SQL: the internal buffers of `NUMERIC` variables, `SQLP_...`, were shown in *Locals*
- SQL: a number got a wrong value when a variable that is `NULL` was assigned to it. Now it is `NULL`, too
- A program could hang at a log point, or at a condition that the extension checks, if it stopped while its source was loaded, for example for a new breakpoint
- The host program could crash if the program came to a breakpoint with a hit count at the moment it was set
- *Pause* could stop the program a second time if it came to a breakpoint at the same moment
- C and C++: expressions like `count>=5` and `count-=5` without blanks gave an error in the *Debug Console*
- `breakOnChange`: a message told that a variable is not watched yet, although it was, if a part of the procedure is in a copybook with its own debug view
- *History*: the breakpoints were changed although the question for the job was cancelled
- With a double-byte CCSID like 1399, the session didn't answer any more after a text that was cut inside of Japanese characters, for example behind a pointer
- With a double-byte CCSID, a new value could lose its end or damage the characters behind it, because i-debugger counted characters instead of bytes
- C and C++: conditions that i-debugger checks itself were wrong for null pointers, for characters like `'\n'` and their numbers, and for watches also for `char` arrays, for example `NAME = 'ABC'`
- Conditions that i-debugger checks itself, for example for texts in SQL: `<` and `>` compare texts in the order of EBCDIC, as IBM i does
- *Break on Value Change* could not be removed if `breakOnChange` had a wrong condition for the same variable
- C and C++: comparisons like `p == 0` and `n >= 2` were refused in *Watch*, but `n++` was accepted and changed the variable at every stop
- SQL procedures, functions and triggers: a breakpoint in your own `.sql` file could be set at a wrong line, because IBM i formats the source of a routine
- SQL: if a comment inside of a statement had several lines, all lines after it were shown too far up in the source from IBM i
- Conditions that i-debugger checks itself: two text variables were compared as numbers if both looked like one, so `'01'` was equal to `'1'`
- Breakpoints in called programs could be missed if the program stopped while i-debugger searched for them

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
