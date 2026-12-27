# FAQ

Questions about things that i-debugger can't change, and what helps.

## Why does a job with a watch suddenly run on without stopping?

IBM i has ended its debugging. This can happen to a job with a watch (*Break on Value Change*) if another debug session with the same program starts or ends. It then doesn't stop at breakpoints any more, either. The job log has CPF1965, "This job is no longer being debugged".

This is an error of IBM i (seen on 7.5). `IDBG` isn't called any more and gets no message. While a job with a watch runs, i-debugger looks into its job log, after 5 seconds for the first time, and tells you in the *Debug Console* if this has happened. If the job ends before that, it only says that the job has ended.

It never happened if the other sessions debugged a copy of the program, if there were only breakpoints, or if other jobs ran the program without a debugger. Less often, only a few changes are missed, so a hit count stops too late, or a watch can't be set (CPF8E2B, "Watch cannot overlap another active watch").

**What helps:** end the session and attach to the job to debug it again. To avoid it, only have one session at a time with the program, or use an own copy of it.

## Why is the source of my SQL routine a different one?

Probably there are two routines with the same name and different parameters. IBM i makes a program for each of them, but both use the same source member, for example `QSQDSRC/MYPROC` (seen on 7.5). It has the source of the routine that was created last. For the other one, the shown source and the breakpoints in your own `.sql` file are wrong.

This also happens if you change the parameters of a routine and run `CREATE OR REPLACE` again: that creates a second routine, and the first one stays.

If IBM i reports that the source was changed, or if it is too short, the *Debug Console* tells you. It doesn't if both were created right after each other, and the source of the last one is longer.

**What helps:** give each routine its own name with `SPECIFIC` before you create it. Then each has its own source member. If you don't need the old one any more, drop it.

## Why can't my service entry point be set (CPF7102)?

Only one session at a time can wait for a call of the same procedure by the same user profile. IBM i refuses the second one with CPF7102, "Unable to add breakpoint or trace" (seen on 7.5).

**What helps:** end the other session first, or wait for another user profile.

## Why does a watch in C or C++ miss a change?

If the last statement of a function changes the variable, IBM i doesn't notice later changes by itself (seen on 7.5). i-debugger sets own breakpoints in the functions of the module to avoid that, but not in all cases:

- Only the first 100 functions of a module have them, and a function has none where your own breakpoint is at its first statement.
- If functions are called more than 2000 times without a change of the variable, i-debugger removes them, because they would make the program slow. The *Debug Console* tells you. The next stop of the watch sets them again.

**What helps:** set a breakpoint at the line that changes the variable, if you know it, or add a statement after it, for example `return;`.
