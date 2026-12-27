/** Checks for names that become part of CL and shell commands */

const NAME = /^[^\s/()'",;*]{1,10}$/;

export function object_name(value: unknown, what: string): string {
  const name = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (!NAME.test(name))
    throw new Error(`${what} is not a valid name: ${JSON.stringify(value)}`);
  return name;
}

/** LIBRARY/OBJECT */
export function qualified_name(value: unknown, what: string): string {
  const parts = typeof value === "string" ? value.split("/") : [];
  if (parts.length !== 2)
    throw new Error(`${what} must be LIBRARY/OBJECT: ${JSON.stringify(value)}`);
  return parts.map(part => object_name(part, what)).join("/");
}

export function qualified_names(value: unknown, what: string): string[] {
  if (value === undefined || value === null)
    return [];
  if (!Array.isArray(value))
    throw new Error(`${what} must be a list`);
  return value.map(entry => qualified_name(entry, what));
}

/** NUMBER/USER/NAME */
export function job_name(value: unknown): string {
  const parts = typeof value === "string" ? value.trim().toUpperCase().split("/") : [];
  if (parts.length !== 3 || !/^\d{6}$/.test(parts[0]) || !NAME.test(parts[1]) || !NAME.test(parts[2]))
    throw new Error(`The job must be NUMBER/USER/NAME, for example 123456/MYUSER/QPADEV0001: ${JSON.stringify(value)}`);
  return parts.join("/");
}

/** CCSID of the texts of a job, empty = that of the job. The value of an input variable of launch.json is a text. */
export function ccsid_number(value: unknown): string {
  if (value === undefined || value === null || value === "")
    return "";
  const number = typeof value === "string" && /^\s*\d+\s*$/.test(value) ? Number(value) : value;
  // 65535 means no conversion
  if (typeof number !== "number" || !Number.isInteger(number) || number < 1 || number > 65534)
    throw new Error(`ccsid must be a number from 1 to 65534, for example 1141: ${JSON.stringify(value)}`);
  return String(number);
}

/** Find the qualified job name in a message like CPC1221, in any language */
export function find_job_name(text: string): string | undefined {
  return /(?<!\d)\d{6}\/[^\s/]{1,10}\/[^\s/]{1,10}/.exec(text)?.[0];
}

export function sh_quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function host_command(library: string): string {
  const lib = object_name(library, "The host library");
  // -b: no conversion, the host program reads and writes UTF-8. -s: no spool files.
  // Never add -i: it would run the host program in the SSH job, which allows threads, and STRDBG fails there (CPF1992).
  // Without -i, the job allows threads, too, if the ILE variable QIBM_MULTI_THREADED is Y, for example for the whole system.
  // -e copies the variables of PASE to ILE, so set it to N there. env -i: only this one is copied, not all of the user.
  return `/QOpenSys/usr/bin/env -i QIBM_MULTI_THREADED=N /QOpenSys/usr/bin/system -ebs ${sh_quote(`CALL PGM(${lib}/IDBG) PARM('${lib}')`)}`;
}
