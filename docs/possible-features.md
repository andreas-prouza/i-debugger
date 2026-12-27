# Possible features

Ideas that came up while working on i-debugger. Nothing here is planned or promised. When one is done, remove it here and add it to the [changelog](../CHANGELOG.md). Ideas that turned out to be impossible are in [not-possible.md](not-possible.md), with the reason.

## Debug sessions

- **Tell when IBM i has ended the debugging of a job.** This can happen to a watch, see [open-bugs.md](open-bugs.md). The job runs on, and nothing tells i-debugger. It could look for CPF1965 in the job log, but that interrupts the job each time, so it should only do it if the program hasn't stopped for a while.

## SQL procedures, functions and triggers

- **Show the source of a routine as SQL.** The source that IBM i returns has a name like `MYPROC.c`, so it is colored as C. It should be `MYPROC.sql`.
