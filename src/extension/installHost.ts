import * as crypto from "node:crypto";
import * as vscode from "vscode";
import { HOST_FILES, host_checksum, install_commands } from "../shared/hostProgram";
import { get_host_state, host_library, run_shell } from "./IBMi";

const INSTALL = "Install";
const UPDATE = "Update";
const START = "Start Anyway";
const DETAILS = "Show Details";

/** The files of the host program that come with this extension, in the order of HOST_FILES */
async function read_files(context: vscode.ExtensionContext): Promise<Uint8Array[]> {
  return Promise.all(HOST_FILES.map(file => vscode.workspace.fs.readFile(vscode.Uri.joinPath(context.extensionUri, "host", file))));
}

/** Upload the source of the host program and build it. Returns true if it worked. */
async function install(files: Uint8Array[], output: vscode.LogOutputChannel, library: string): Promise<boolean> {
  const commands = install_commands(library, crypto.randomBytes(8).toString("hex"));
  const run = async (command: string, input?: Uint8Array) => {
    const { code, text } = await run_shell(command, input);
    if (text.trim())
      output.info(text.trim());
    if (code !== 0)
      throw new Error(text.trim().split("\n").slice(-6).join(" ") || `Exit code ${code}`);
  };

  try {
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "i-debugger" }, async progress => {
      progress.report({ message: "Copying the host program to IBM i..." });
      await run(commands.create);
      try {
        for (const [index, file] of HOST_FILES.entries())
          await run(commands.write(file), files[index]);
        progress.report({ message: `Building ${library}/IDBG...` });
        await run(commands.build);
      } finally {
        await run_shell(commands.remove).catch(error => output.warn(String(error)));
      }
    });
    const state = await get_host_state(library, host_checksum(files));
    if (state !== "current")
      throw new Error(state === "changed" ? "The build has ended, but the program was built from other sources"
        : "The build has ended, but the program was not created");
    return true;
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    output.error(`Installation of ${library}/IDBG: ${text}`);
    void vscode.window.showErrorMessage(`The host program could not be installed. ${text}`, DETAILS)
      .then(choice => { if (choice === DETAILS) output.show(); });
    return false;
  }
}

/**
 * Before a debug session: is the host program there? If not, install it when the user agrees.
 * Returns false if the session can't start.
 */
export async function ensure_host(context: vscode.ExtensionContext, output: vscode.LogOutputChannel, always = false): Promise<boolean> {
  const library = host_library();
  let files;
  let state;
  try {
    files = await read_files(context);
    state = await get_host_state(library, host_checksum(files));
  } catch (error) {
    // Not connected, or no SQL. The start of the session shows what is wrong.
    output.warn(`Check of the host program: ${error instanceof Error ? error.message : String(error)}`);
    if (!always)
      return true;
    void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    return false;
  }
  if (state === "current" && !always)
    return true;
  if (state === "no authority") {
    void vscode.window.showErrorMessage(`You have no authority to ${library}/IDBG on this IBM i. You need *USE for the library and the program. Or choose another library in the setting i-debugger.hostLibrary.`);
    return false;
  }
  if (state === "other program") {
    void vscode.window.showErrorMessage(`${library}/IDBG exists on this IBM i, but it is not the host program of i-debugger. Choose another library in the setting i-debugger.hostLibrary.`);
    return false;
  }

  if (state === "newer") {
    // Never replace it: other users of this library need it. It still understands this extension.
    void vscode.window.showWarningMessage(`${library}/IDBG on this IBM i is newer than this extension. Update i-debugger in VS Code.`);
    return !always;
  }

  const button = state === "missing" ? INSTALL : UPDATE;
  // Other users of the library can have another build of the same version. It must be possible to work with it.
  const buttons = state === "changed" && !always ? [button, START] : [button];
  const choice = await vscode.window.showInformationMessage(
    state === "missing" ? "Install the host program of i-debugger on this IBM i?"
      : state === "outdated" || state === "changed" ? "Update the host program of i-debugger on this IBM i?"
      : "The host program of i-debugger is up to date. Build it again?",
    {
      modal: true,
      detail: (state === "missing"
        ? `Debugging needs the program ${library}/IDBG. i-debugger copies its source to IBM i and compiles it there. The library is created if it doesn't exist.`
        : (state === "changed" ? `${library}/IDBG has the version of this extension, but it was built from other sources. ` : "")
          + `${library}/IDBG is compiled again. Debug sessions that use it now, also those of other users, will fail.`)
        + " This needs the ILE C compiler and takes a few seconds.",
    }, ...buttons);
  if (choice === START)
    return true;
  if (choice !== button)
    return false;
  const installed = await install(files, output, library);
  if (installed)
    void vscode.window.showInformationMessage(`${library}/IDBG is installed.`);
  return installed;
}
