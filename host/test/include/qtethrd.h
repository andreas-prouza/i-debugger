#ifndef FAKE_QTETHRD_H
#define FAKE_QTETHRD_H
void QteStopDebuggedJob(void *);
void QteRetrieveDebuggedThreads(char *, int *, char *, char *, int *, void *);
void QteChangeCurrentThread(char *, void *);
#endif
