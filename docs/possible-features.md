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

- **Long `UCS2` variables with a varying length.** Only the first 512 characters are shown, and the value is marked. `EVAL NAME :U 1000` returns more, but the current length has to be read first.
- **Assign more than 8000 characters.** The extension could assign the text in parts with `%SUBSTR`. For a `VARCHAR`, the length has to be set, too.
- **Texts longer than 65535 characters.** IBM i returns no more at once (CPF7E5B). `%SUBSTR` could read the rest in parts.
- **Suggestions in the Debug Console.** Complete the names of variables while typing. `VARS` already returns them.

## Pointers, LOBs and SQL

- **Show the text behind a pointer.** A `char` pointer of C shows up to 256 characters. An RPG pointer only shows its address; `P :X 16` in the *Debug Console* shows what it points to, in hexadecimal.
- **Large `SQLTYPE(CLOB:n)` variables.** If one is declared with more than 65535 bytes, it is always marked as cut off, also with a short text. Its field `_LEN` has the real length.
- **Contents of LOB locators.** Only the number of the locator is shown. The debugger of IBM i can't read what is behind it; that needs SQL in the debugged job.
- **Texts in the conditions of SQL breakpoints.** `V_NAME = 'ABC'` is refused, because IBM i can't compare a `char` array. The extension could check it after the stop, as for watches.
- **Change a text in SQL.** Character by character, `NAME.DAT[0] = 'A'`, and then the length.
- **Find the right block for a name.** If two blocks of an SQL source have a variable with the same name, the user has to write `SQLP_L2.V_COUNT`. The position in the source tells which one is meant.

## Debug profiles

- **Save watches that stop the program.** A profile saves breakpoints and watched variables, but not *Break on Value Change*. A local variable only exists while its procedure runs, so its watch could only be set later.

## Debug history

- A list of the last debug sessions. Include settings like in a profile. So it can be reused or saved to a profile
