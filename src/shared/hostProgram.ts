/** Is the host program installed on IBM i, and is it the version this extension needs? */

import { object_name, sh_quote } from "./names";

/** Must be the HOST_VERSION of host/idbg.c */
export const HOST_VERSION = "0.3.0";

/** What is needed to build it. idbg.c includes the other sources. */
export const HOST_FILES = ["idbg.c", "state.h", "text.c", "views.c", "breaks.c", "session.c", "commands.c", "variables.c", "run.c", "entries.c", "build.sh"];

/** build.sh writes this text and the version into the text of the program */
const HOST_TEXT = "i-debugger host program";

export type HostState = "current" | "missing" | "outdated" | "newer" | "other program";

export function host_state_sql(library: string): string {
  return `SELECT OBJTEXT FROM TABLE(QSYS2.OBJECT_STATISTICS('${object_name(library, "The host library")}', '*PGM', 'IDBG'))`;
}

export function host_state(rows: Record<string, unknown>[]): HostState {
  if (rows.length === 0)
    return "missing";
  const text = String(rows[0].OBJTEXT ?? "").trim();
  if (!text.startsWith(HOST_TEXT))
    return "other program";
  const difference = compare_versions(text.slice(HOST_TEXT.length), HOST_VERSION);
  return difference === 0 ? "current" : difference > 0 ? "newer" : "outdated";
}

/** Text without a version is older than every version */
function compare_versions(a: string, b: string): number {
  const parts = (text: string) => (/\d+(\.\d+)*/.exec(text)?.[0] ?? "").split(".").map(Number);
  const [left, right] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(left.length, right.length); i++)
    if ((left[i] ?? 0) !== (right[i] ?? 0))
      return (left[i] ?? 0) - (right[i] ?? 0);
  return 0;
}

/** Shell commands for the installation. The files are written by "cat" from stdin. */
export function install_commands(library: string, id: string): { create: string, write: (file: string) => string, build: string, remove: string } {
  const lib = object_name(library, "The host library");
  if (!/^[0-9a-f]+$/.test(id))
    throw new Error("Wrong folder name");
  // Only for the owner, in the home directory if there is one
  const folder = `F="$HOME"; [ -n "$F" ] && [ "$F" != / ] && [ -d "$F" ] && [ -w "$F" ] || F=/tmp; F="$F/.i-debugger-${id}"`;
  const shell = (script: string) => `/QOpenSys/usr/bin/sh -c ${sh_quote(`${folder}; ${script}`)}`;
  return {
    create: shell("umask 077; mkdir \"$F\""),
    write: file => {
      if (!/^[a-z.]+$/.test(file))
        throw new Error("Wrong file name");
      return shell(`umask 077; cat > "$F/${file}"`);
    },
    build: shell(`/QOpenSys/usr/bin/sh "$F/build.sh" ${sh_quote(lib)} </dev/null 2>&1`),
    remove: shell(`rm -f ${[...HOST_FILES, "idbg.lst"].map(file => `"$F"/${file}`).join(" ")}; rmdir "$F"`),
  };
}
