# Possible features

Ideas that came up while working on i-debugger. Nothing here is planned or promised. When one is done, remove it here and add it to the [changelog](../CHANGELOG.md). Ideas that turned out to be impossible are in [not-possible.md](not-possible.md), with the reason.

- **Create a debug profile without a session.** A profile can only be made by saving a session. A command could ask for the program and open the list of *Edit Debug Profile*.
- **Show the listing if the source is gone.** A program with `DBGVIEW(*ALL)` has a source view and a listing view. If its source was deleted or the user has no authority to it, the source view can't be read (CPF9598), and the user has to choose the listing with *Switch Debug View*. i-debugger could do this by itself.
