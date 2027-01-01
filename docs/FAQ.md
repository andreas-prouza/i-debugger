# FAQ

Questions about things that i-debugger can't change, and what helps.

## Why does my program run to its end without stopping?

- **It has no debug data.** The *Debug Console* then says "The program has no debug views". For an ILE program, `DSPPGM ... DETAIL(*MODULE)` with option 5 at a module shows it, too. **What helps:** compile the program with `DBGVIEW(*SOURCE)`, and an OPM program with `OPTION(*SRCDBG)`.
- **The first stop is switched off.** Without a breakpoint, a program stops at its first statement, but not with `"stopOnEntry": false`. **What helps:** remove it from `launch.json`, or set it with *Edit Debug Profile*.
- **The breakpoint is at a place that isn't reached.** A gray breakpoint isn't set at all; hold the mouse over it to see why. **What helps:** start with `"stopOnEntry": true` and step from there.
- **The breakpoint is in another program.** i-debugger finds bound service programs and programs that are called with a fixed name, but not one whose name is in a variable. **What helps:** add it to `additionalPrograms`, or a service program to `servicePrograms`.

## Why do I see an error instead of the source?

IBM i doesn't store the source in a program with `DBGVIEW(*SOURCE)`, only where it was. If the source was deleted, moved or renamed after that, or if you have no authority to it, IBM i can't show it: CPF9598 for a stream file, CPF9565 for a member, CPF9588 for an OPM program.

If the program has a listing, i-debugger shows that one instead, and tells it in the *Debug Console*. The listing is stored in the program itself, but only exists with `DBGVIEW(*LIST)` or `DBGVIEW(*ALL)`. A local file with the source is used in any case.

If only some files of a debug view are missing, for example one copybook, the rest of the source is still shown, with the same line numbers. The gap has the name of the file that is missing. Only for a stop inside of the gap, the listing is shown.

**What helps without a listing:** get authority to the source, or compile the program again.

## Why does a job with a watch suddenly run on without stopping?

IBM i has ended its debugging. This can happen to a job with a watch (*Break on Value Change*) if another debug session with the same program starts or ends. It then doesn't stop at breakpoints any more, either. The job log has CPF1965, "This job is no longer being debugged".

This is an error of IBM i (seen on 7.5 and 7.6). `IDBG` isn't called any more and gets no message. While a job with a watch runs, i-debugger looks into its job log, after 5 seconds for the first time, and tells you in the *Debug Console* if this has happened. If the job ends before that, it only says that the job has ended. Rarely, the job log has no message either (2 of 18 jobs in a test on 7.6): then nobody can tell you.

It never happened if the other sessions debugged a copy of the program, if there were only breakpoints, or if other jobs ran the program without a debugger. A watch can also fail then (CPF8E2B, "Watch cannot overlap another active watch"). With an SQL routine, that happens nearly every time: only one job at a time can have a watch in it.

**What helps:** end the session and attach to the job to debug it again. To avoid it, only have one session at a time with the program, or use an own copy of it.

## Why does a watch miss a change, or its hit count stop too late?

Probably another debug session also had a watch at this moment. Then IBM i sometimes doesn't call `IDBG` for a change, and there is no message about it. This is an error of IBM i (seen on 7.5 and 7.6). The sessions don't need to debug the same program: it also happens with different ones. In a test with six sessions that set their watches again and again, 1 of 10 hit counts was wrong on 7.5 and 1 of 3 on 7.6, mostly by one or two changes.

It never happened with only one session, or if the other sessions only had breakpoints. The hit counts of breakpoints were always right.

**What helps:** start the session again when no other one has a watch. If you need an exact count, use a breakpoint after the change instead.

## Why is the source of my SQL routine a different one?

Probably there are two routines with the same name and different parameters. IBM i makes a program for each of them, but both use the same source member, for example `QSQDSRC/MYPROC` (seen on 7.5). It has the source of the routine that was created last. For the other one, the shown source and the breakpoints in your own `.sql` file are wrong.

This also happens if you change the parameters of a routine and run `CREATE OR REPLACE` again: that creates a second routine, and the first one stays.

If IBM i reports that the source was changed, or if it is too short, the *Debug Console* tells you. It doesn't if both were created right after each other, and the source of the last one is longer.

**What helps:** give each routine its own name with `SPECIFIC` before you create it. Then each has its own source member. If you don't need the old one any more, drop it.

## Why can't my service entry point be set (CPF7102)?

Only one session at a time can wait for a call of the same procedure by the same user profile. IBM i refuses the second one with CPF7102, "Unable to add breakpoint or trace" (seen on 7.5).

An entry of the view *Service Entry Points* that is switched on counts as such a session, too.

**What helps:** end the other session or switch off the entry first, or wait for another user profile.

## Why is my program so slow with a watch?

A watch (*Break on Value Change*, `breakOnChange`) costs time in IBM i itself. Most likely, it checks every change of the storage around the variable, also of other variables next to it. It is the same with and without i-debugger's own breakpoints. In a test, a loop that only adds 1 to a counter next to the watched variable ran about 200,000 passes in 5 seconds on 7.6, and more than 500 million without a watch. A program that does more than that in each pass slows down much less.

A local variable in `breakOnChange` costs a bit more: its watch has to be set again in every call of the procedure. That takes about 4 milliseconds per call (measured with RPG and C on 7.5).

A condition is fast, and so is a hit count, also together: a change that doesn't meet it takes 1 to 4 milliseconds (measured with RPG and C on 7.5).

Only some comparisons have to be checked outside of IBM i, and then every change takes about 0.3 seconds:

- A text with characters that the CCSID of the job doesn't have, with double-byte characters, or with a no-break space or a control character at its end. Only the changes with such a value take longer
- Two texts in an SQL routine or in C. A text with a value in quotes is fast
- Numbers with more than 15 digits
- A text in an SQL routine that has its own CCSID, for example `VARCHAR(20) CCSID 1208`

If such a comparison is joined with a fast one by `AND`, only the changes that meet the fast one take longer: `NAME1 = NAME2 AND COUNT = 5`.

**What helps:** set the watch as late as possible: a breakpoint shortly before the interesting part, and *Break on Value Change* there. Remove it when you don't need it any more.

## Why does a watch in C or C++ miss a change?

If the last statement of a function changes the variable, IBM i doesn't notice later changes by itself (seen on 7.5). i-debugger sets own breakpoints in the functions of the module to avoid that, but not in all cases:

- Only the first 100 functions of a module have them, and a function has none where your own breakpoint is at its first statement.
- If functions are called more than 2000 times without a change of the variable, i-debugger removes them, because they would make the program slow. The *Debug Console* tells you. The next stop of the watch sets them again.
- For a global variable, i-debugger also stops at the first statement of the main function, to set the watch again in the next call of the program. If the program comes there again and again, for example with `goto`, it removes this breakpoint after 2000 stops, with a message in the *Debug Console*. Then changes in the next call can be missed.

**What helps:** set a breakpoint at the line that changes the variable, if you know it, or add a statement after it, for example `return;`.

## Why is a calculation with a `decimal` wrong in C?

The debugger of IBM i ignores the decimals of a `decimal` as soon as it calculates with it (seen on 7.5): if `price` is 2.75, `price + 1` is 3. So a condition like `price + 1 > 3` is not met, and the *Debug Console* shows 3, too. i-debugger can't change that.

**What helps:** compare the variable itself, for example `price > 2`. i-debugger does this comparison with all decimals.
