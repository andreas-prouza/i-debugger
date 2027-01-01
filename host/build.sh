#!/usr/bin/sh
#
# Build the host program on IBM i. Run it in an SSH session (PASE shell):
#
#   sh build.sh [library]        default library: IDEBUGGER
#
# Needs the ILE C compiler (5770WDS) and QSYSINC (5770SS1 option 13, "System Openness Includes").
# The compiler listing is written to idbg.lst in the folder of this script.

LIB=${1:-IDEBUGGER}
DIR=$(cd "$(dirname "$0")" && pwd)
LISTING="$DIR/idbg.lst"
# The extension reads the version from the text of the program
VERSION=$(sed -n 's/^#define HOST_VERSION *"\([0-9.]*\)".*/\1/p' "$DIR/idbg.c")
# ... and a checksum of the sources, in the order of HOST_FILES in src/shared/hostProgram.ts. So it notices a program
# with the same version that was built from other sources.
CHECKSUM=$(cd "$DIR" && cat idbg.c state.h text.c views.c breaks.c session.c commands.c variables.c run.c conditions.c entries.c bound.c build.sh | cksum | cut -d ' ' -f 1)
if [ -z "$VERSION" ] || [ -z "$CHECKSUM" ]; then
  echo "The version or the checksum of the sources in $DIR could not be read"
  exit 1
fi
TEXT="i-debugger host program $VERSION $CHECKSUM"

cl() {
  echo "> $1"
  system "$1"
}

if ! system "CHKOBJ OBJ(QSYS/CRTCMOD) OBJTYPE(*CMD)" >/dev/null 2>&1; then
  echo "The ILE C compiler is not installed on this IBM i (5770WDS option 51). It is needed to build the host program."
  exit 1
fi

for HEADER in QTEDBGS QTETHRD QTEDMPV QTQICONV; do
  if ! system "CHKOBJ OBJ(QSYSINC/H) OBJTYPE(*FILE) MBR($HEADER)"; then
    echo "Header $HEADER is missing in QSYSINC/H (5770SS1 option 13, System Openness Includes). Headers with similar names:"
    ls /QSYS.LIB/QSYSINC.LIB/H.FILE | grep -E '^(QTE|QTQ)'
    exit 1
  fi
done

system -q "CHKOBJ OBJ(QSYS/$LIB) OBJTYPE(*LIB)" 2>/dev/null || cl "CRTLIB LIB($LIB) TEXT('i-debugger host program')" || exit 1

# The source is plain ASCII. Its string literals only use characters that are the same in every
# EBCDIC code page, so the target CCSID 37 works on every system.
for FILE in "$DIR"/*.c "$DIR"/*.h; do
  setccsid 819 "$FILE" || echo "Warning: the CCSID of $FILE could not be set"
done

# OUTPUT(*PRINT): the system command writes the spooled listing to its output
CRTCMOD="CRTCMOD MODULE($LIB/IDBG) SRCSTMF('$DIR/idbg.c') SYSIFCOPT(*IFSIO) DBGVIEW(*SOURCE) TGTCCSID(37) OUTPUT(*PRINT) TEXT('$TEXT')"
echo "> $CRTCMOD"
if ! system "$CRTCMOD" > "$LISTING" 2>&1; then
  echo "The module was not created. Messages:"
  grep -E '(CZM|CZS|CPF|CPD|MCH)[0-9A-F]{4}' "$LISTING" || tail -n 40 "$LISTING"
  echo "Full listing: $LISTING"
  exit 1
fi

# The named activation group is essential: the system calls IDBG again as a handler while it is running
cl "CRTPGM PGM($LIB/IDBG) MODULE($LIB/IDBG) BNDSRVPGM((QSYS/QTEDBGS) (QSYS/QTETHRD)) ACTGRP(IDEBUGGER) TEXT('$TEXT')" || exit 1

echo "Done: $LIB/IDBG"
