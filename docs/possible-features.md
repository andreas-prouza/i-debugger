# Possible features

Ideas that came up while working on i-debugger. Nothing here is planned or promised. When one is done, remove it here and add it to the [changelog](../CHANGELOG.md).

## Debug views

- **Default debug view.** An option in `launch.json`, for example `"debugView": "listing"`. Today the choice of *Switch Debug View* is only for one module and ends with the session. A debug profile would then save it, too.
- **Show the text of the view although there is a local file.** A source view opens the local file, so the source with its copybooks expanded can't be seen as one text.

## Breakpoints

- **Log points.** Write a text with values to the *Debug Console* and go on, without a stop for the user. The host program can already go on by itself after a watch (`SKIP`).
- **Hit count.** Stop only at the tenth time, for example. IBM i has no such condition as far as we know, so the extension would have to count. Every stop costs time.
- **Function breakpoints.** Enter the name of a procedure instead of a line. `ENTRY` already finds the first statement of a procedure.
- **`NOT` in the conditions of service entry points and watches.** Today it is refused with a message.

## Variables

- **Clear a text.** Editing a value to an empty text fails with CPF7E15, because the debugger of IBM i doesn't accept `''`. One blank works, but gives a `VARCHAR` the length 1.
- **Texts longer than 65535 characters.** IBM i returns no more at once (CPF7E5B). `%SUBSTR` could read the rest in parts.
- **Suggestions in the Debug Console.** Complete the names of variables while typing. `VARS` already returns them.

## Debug profiles

- **Save watches that stop the program.** A profile saves breakpoints and watched variables, but not *Break on Value Change*. A local variable only exists while its procedure runs, so its watch could only be set later.
