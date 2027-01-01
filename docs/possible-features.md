# Possible features

Ideas that came up while working on i-debugger. Nothing here is planned or promised. When one is done, remove it here and add it to the [changelog](../CHANGELOG.md). Ideas that turned out to be impossible are in [not-possible.md](not-possible.md), with the reason.

- **Create a debug profile without a session.** A profile can only be made by saving a session. A command could ask for the program and open the list of *Edit Debug Profile*.
- **Show the listing if the source is gone.** A program with `DBGVIEW(*ALL)` has a source view and a listing view. If its source was deleted or the user has no authority to it, the source view can't be read (CPF9598), and the user has to choose the listing with *Switch Debug View*. i-debugger could do this by itself.
- **Faster `breakOnChange` for local variables.** The extension sets the watch of a local variable again in every call of its procedure, which takes about 0.4 seconds (measured with C on 7.5 and 7.6). The host program could do this by itself, as it does for global variables.
- **Answer the message of a waiting job.** *Attach to Job* shows the message that a job in `MSGW` waits for, but it must be answered on IBM i, for example with `WRKMSG`. The extension could show the possible answers and send one with `SNDRPY`. It needs the message queue and the key: `QSYS2.MESSAGE_QUEUE_INFO` has both, but all message queues must be searched if it isn't `QSYSOPR` or the one of the user.
- **Use the settings of a profile in `launch.json`.** With `"profile": "name"`, only the breakpoints of the profile are used. Its settings, for example `updateProductionFiles` or the command, must be repeated in `launch.json`. They could be the default for everything that is missing there.
