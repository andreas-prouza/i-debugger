import { object_name, qualified_name } from "./names";
import { Profile } from "./profiles";

/** An entry of the view Service Entry Points: the first job that calls the program is debugged */
export interface ServiceEntryPoint {
  id: string;
  /** LIBRARY/OBJECT */
  program: string;
  /** It is a service program. Then there is a procedure */
  is_service_program?: boolean;
  /** Default: the main procedure */
  procedure?: string;
  user: string;
  condition?: string;
  /** Name of a debug profile for the other settings, see entry_settings */
  profile?: string;
}

/** Internal field of a debug configuration: the ID of the entry that has caught a job */
export const SERVICE_ENTRY = "__serviceEntry";

/** What an entry takes from a debug profile. The entry itself has the program, the user and the condition */
const ENTRY_SETTINGS = ["additionalPrograms", "servicePrograms", "updateProductionFiles", "debugView", "ccsid"];

export function entry_settings({ configuration, watch, breakOnChange }: Profile): Record<string, unknown> {
  const settings = { ...Object.fromEntries(Object.entries(configuration).filter(([name]) => ENTRY_SETTINGS.includes(name))),
    ...watch.length > 0 && { watch }, ...breakOnChange && { breakOnChange } };
  const variable = /\$\{[^}]*\}/.exec(JSON.stringify(settings))?.[0];
  if (variable)
    throw new Error(`The debug profile has ${variable}. VS Code only knows its value at the start of a debug session, not for a service entry point`);
  return settings;
}

/** The debug configuration that waits for the call */
export function entry_configuration(type: string, { program, is_service_program, procedure, user, condition }: Omit<ServiceEntryPoint, "id">, profile?: Profile) {
  return {
    ...profile && entry_settings(profile),
    type, request: "attach", name: `Wait for a call of ${procedure ? `${procedure} in ` : ""}${program}`,
    ...!is_service_program && { program },
    serviceEntryPoint: { user, ...is_service_program && { serviceProgram: program }, ...procedure && { procedure }, ...condition && { condition } },
  };
}

/** IBM i only lets one session wait for the same procedure and user */
export function is_same_entry(a: Omit<ServiceEntryPoint, "id">, b: Omit<ServiceEntryPoint, "id">): boolean {
  return a.program === b.program && !a.is_service_program === !b.is_service_program && (a.procedure ?? "") === (b.procedure ?? "") && a.user === b.user;
}

const object_key = (type: string, program: string) => `${type} ${program}`;
const object_type = ({ is_service_program }: Pick<ServiceEntryPoint, "is_service_program">) => is_service_program ? "*SRVPGM" : "*PGM";

/** When the programs were created: after a new compilation, IBM i doesn't catch a job at the old entry point any more (seen on 7.5) */
export function created_sql(entries: Pick<ServiceEntryPoint, "program" | "is_service_program">[]): string {
  const objects = new Map(entries.map(entry => [object_key(object_type(entry), entry.program), entry]));
  return [...objects].map(([key, entry]) => {
    const [library, name] = qualified_name(entry.program, "The program").split("/").map(part => object_name(part, "The program"));
    return `SELECT '${key}' AS PROGRAM, VARCHAR(OBJCREATED) AS CREATED FROM TABLE(QSYS2.OBJECT_STATISTICS('${library}', '${object_type(entry)}', '${name}'))`;
  }).join(" UNION ALL ");
}

/** Result of created_sql for one entry. Undefined: the program is missing at the moment, or there is no authority */
export function created_at(rows: Record<string, unknown>[], entry: Pick<ServiceEntryPoint, "program" | "is_service_program">): string | undefined {
  const row = rows.find(({ PROGRAM }) => String(PROGRAM).trim() === object_key(object_type(entry), entry.program));
  return row?.CREATED ? String(row.CREATED) : undefined;
}
