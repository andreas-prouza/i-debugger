# Open bugs

Bugs that are known and not fixed yet. When one is fixed, remove it here and add it to the [changelog](../CHANGELOG.md). If it can't be fixed, for example because it is an error of IBM i, move it to the [FAQ](FAQ.md). Ideas for new features are in [possible-features.md](possible-features.md).

- **RPG with `MAIN(...)`: the wrong main procedure.** If the module also has a procedure with the name of the module itself, i-debugger takes that one for the main procedure, because IBM i only tells the module. Then the program doesn't stop at its first statement, but in that procedure. A service entry point waits for the wrong procedure, too: enter the name in `procedure`. Otherwise, set a function breakpoint. Found in a review, not seen in a real program.
