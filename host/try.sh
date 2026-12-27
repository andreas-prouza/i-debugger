#!/usr/bin/sh
#
# Try the host program on IBM i without VS Code. Run it in an SSH session (PASE shell):
#
#   sh try.sh MYLIB/MYPGM 25 [library]
#
# Submits MYLIB/MYPGM, sets a breakpoint at source line 25 and shows if the debugger gets the stop.
# The program must be compiled with DBGVIEW(*SOURCE) and must run without parameters.

PGM=$1
LINE=$2
LIB=${3:-IDEBUGGER}
if [ -z "$PGM" ] || [ -z "$LINE" ]; then
  echo "Usage: sh try.sh MYLIB/MYPGM line [library]"
  exit 2
fi

SUBMITTED=$(system "SBMJOB CMD(CALL PGM($PGM)) JOB(IDBGTRY) HOLD(*YES) JOBQ(QSYS/QUSRNOMAX)" 2>&1)
JOB=$(echo "$SUBMITTED" | sed -n 's|.*\([0-9]\{6\}/[^/ ]*/IDBGTRY\).*|\1|p' | head -n 1)
if [ -z "$JOB" ]; then
  echo "The job could not be submitted: $SUBMITTED"
  exit 1
fi
echo "Job $JOB"

LOG=/tmp/idbg_try_$$.log
(
  printf '1\tHELLO\n2\tATTACH\t%s\t1\t0\t%s\t\n' "$JOB" "$PGM"
  sleep 8
  printf '3\tBREAK\t*TEXT\t%s\n4\tGO\n' "$LINE"
  sleep 5
  printf '5\tSTEP\tOVER\n'
  sleep 3
  printf '6\tQUIT\t1\n'
  sleep 2
) | /QOpenSys/usr/bin/env -i QIBM_MULTI_THREADED=N /QOpenSys/usr/bin/system -ebs "CALL PGM($LIB/IDBG) PARM('$LIB')" 2>&1 | tee "$LOG"

# If the attach failed, the submitted job is still held
if ! grep "^R$(printf '\t')2$(printf '\t')OK" "$LOG" >/dev/null; then
  system "ENDJOB JOB($JOB) OPTION(*IMMED)"
fi

echo
echo "---- Result ----"
TAB=$(printf '\t')
result() {
  if grep "^$1" "$LOG" >/dev/null; then echo "yes  $2"; else echo "NO   $2"; fi
}
result "E${TAB}HOST"          "1. The host program runs over SSH"
result "R${TAB}2${TAB}OK"     "2. It is attached to the job (STRSRVJOB, STRDBG)"
if grep "did not call the debug session handler" "$LOG" >/dev/null; then
  echo "NO   3. The system reports the released job (*RLSJOB)"
else
  result "E${TAB}READY"       "3. The system reports the released job (*RLSJOB)"
fi
result "R${TAB}3${TAB}OK"     "4. The breakpoint is set"
result "E${TAB}STOP${TAB}01"  "5. The stop handler is called while the host program waits"
result "E${TAB}STOP${TAB}001" "6. Stepping works"
echo "Log: $LOG"
