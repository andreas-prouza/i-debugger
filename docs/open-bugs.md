# Open bugs

Bugs that are known and not fixed yet. When one is fixed, remove it here and add it to the [changelog](../CHANGELOG.md). Ideas for new features are in [possible-features.md](possible-features.md).

## Watches and a second debug session with the same program

If a job has a watch (*Break on Value Change*) and another debug session with the same program starts or ends, IBM i can end the debugging of the first job. The program then runs on without stopping, also at breakpoints. Its job log has CPF1965, "This job is no longer being debugged". Less often, only a few changes of the variable are missed, so a hit count stops too late. A watch can also fail with CPF8E2B, "Watch cannot overlap another active watch".

This is an error of IBM i (seen on 7.5), not of i-debugger: `IDBG` isn't called any more and gets no message. In a test of 30 seconds, three sessions with a watch lost their job 12 times while three others started and ended sessions all the time. It never happened if the others debugged a copy of the program, if the three only had breakpoints, or if other jobs ran the program without a debugger. Without a second session on the same program, 32 of 32 sessions with a watch stopped at exactly the right change.

**What helps:** one session at a time per program if it has a watch, or an own copy of the program.

## SQL: a breakpoint on a `WHILE` line stops twice at first, and not in the later passes

If a procedure, function or trigger comes to a line with `WHILE`, IBM i reports the breakpoint there twice (seen on 7.5). So the program stops twice, a log point is written twice, and a hit count counts 2. In the later passes, it doesn't stop at all: the generated C program checks the condition again in another statement of the same line, and the breakpoint is only at the first one.

**What helps:** set the breakpoint on the first statement in the loop. A step isn't stopped twice.

## SQL: two procedures with the same name and different parameters

IBM i makes a program for each of them, but both use the same source member, for example `QSQDSRC/MYPROC` (seen on 7.5). It has the source of the one that was created last. For the other one, the shown source and the breakpoints in your own `.sql` file are wrong. i-debugger shows the message that the source was changed after the compilation. This also happens if you change the parameters of a procedure and run `CREATE OR REPLACE` again: that creates a second procedure, and the first one stays.

**What helps:** give each of them its own name with `SPECIFIC`, or drop the old one.

## Service entry points: two sessions for the same program and user

Only one session at a time can wait for a call of the same procedure by the same user profile. For the second one, IBM i returns CPF7102, "Unable to add breakpoint or trace" (seen on 7.5). i-debugger shows this message, but it doesn't tell the reason.

**What helps:** end the other session first, or wait for another user profile.
