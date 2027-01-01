/* Test replacement for the IBM i header, parameters as documented by IBM */
#ifndef FAKE_QTEDBGS_H
#define FAKE_QTEDBGS_H
void QteStartSourceDebug(char *, void *);
void QteEndSourceDebug(void *);
void QteRetrieveModuleViews(void *, int *, char *, char *, char *, char *, char *, void *);
void QteRegisterDebugView(int *, int *, char *, char *, char *, char *, char *, int *, void *);
void QteRetrieveViewText(void *, int *, int *, int *, int *, int *, void *);
void QteRetrieveViewFile(void *, int *, void *, int *, char *, int *, void *);
void QteMapViewPosition(void *, int *, int *, int *, int *, int *, void *);
void QteAddBreakpoint(int *, int *, int *, int *, void *);
void QteRemoveBreakpoint(int *, int *, int *, int *, void *);
void QteRemoveAllBreakpoints(int *, char *, void *);
void QteRemoveDebugView(int *, void *);
void QteStep(int *, int *, char *, void *);
void QteSubmitDebugCommand(void *, int *, int *, char *, int *, char *, void *);

void QteRetrieveStatementView(char *, int *, int *, int *, int *, void *);
void QteRegSrvEntPntStpHdlr(char *, void *);
#endif
