/* Record I/O of IBM i, as far as the host program needs it. See fake_api.c */
#ifndef RECIO_H
#define RECIO_H
#include <stddef.h>
typedef struct fake_records _RFILE;
typedef struct { int num_bytes; } _RIOFB_T;
#define __DFT 0x0B000100
_RFILE *_Ropen(const char *, const char *, ...);
_RIOFB_T *_Rreadn(_RFILE *, void *, size_t, int);
int _Rclose(_RFILE *);
#endif
