/** Is the host program installed on IBM i, and is it the version this extension needs? */

import { object_name, sh_quote } from "./names";

/** Must be the HOST_VERSION of host/idbg.c */
export const HOST_VERSION = "0.5.4";

/** What is needed to build it. idbg.c includes the other sources. build.sh has the same list for the checksum. */
export const HOST_FILES = ["idbg.c", "state.h", "text.c", "views.c", "breaks.c", "session.c", "commands.c", "variables.c", "run.c", "conditions.c", "entries.c", "bound.c", "build.sh"];

/** build.sh writes this text, the version and the checksum of HOST_FILES into the text of the program */
const HOST_TEXT = "i-debugger host program";

/** "changed": the same version, but built from other sources */
export type HostState = "current" | "missing" | "outdated" | "changed" | "newer" | "other program" | "no authority";

/** The same as the command "cksum" of POSIX for all files together */
export function host_checksum(files: Uint8Array[]): string {
  let sum = 0;
  let length = 0;
  const add = (byte: number) => {
    sum ^= byte << 24;
    for (let bit = 0; bit < 8; bit++)
      sum = sum < 0 ? (sum << 1) ^ 0x04c11db7 : sum << 1;
  };
  for (const file of files) {
    file.forEach(add);
    length += file.length;
  }
  for (; length > 0; length = Math.floor(length / 256))
    add(length % 256);
  return String(~sum >>> 0);
}

export function host_state_sql(library: string): string {
  return `SELECT OBJTEXT FROM TABLE(QSYS2.OBJECT_STATISTICS('${object_name(library, "The host library")}', '*PGM', 'IDBG'))`;
}

/**
 * SQL returns no row if the user has no authority to the library, the same as if the program is missing (seen on 7.5).
 * This command tells the difference.
 */
export function host_check_command(library: string): string {
  return `CHKOBJ OBJ(${object_name(library, "The host library")}/IDBG) OBJTYPE(*PGM) AUT(*USE)`;
}

/** Messages of CHKOBJ: no authority to the object, the library, or the object in the library */
export function is_not_authorized(message_ids: string[]): boolean {
  return message_ids.some(id => ["CPF9802", "CPF9820", "CPF9821"].includes(id));
}

/** `checksum`: of the files that this extension would install */
export function host_state(rows: Record<string, unknown>[], checksum: string): HostState {
  if (rows.length === 0)
    return "missing";
  const text = String(rows[0].OBJTEXT ?? "").trim();
  if (!text.startsWith(HOST_TEXT))
    return "other program";
  const built = text.slice(HOST_TEXT.length).trim();
  const difference = compare_versions(built, HOST_VERSION);
  if (difference !== 0)
    return difference > 0 ? "newer" : "outdated";
  return built.split(/\s+/)[1] === checksum ? "current" : "changed";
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
