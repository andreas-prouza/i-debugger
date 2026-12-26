/* Test replacement for the IBM i header: no conversion between code pages */
#ifndef FAKE_QTQICONV_H
#define FAKE_QTQICONV_H
#include <iconv.h>
typedef struct {
  int CCSID; int cnv_alternative; int subs_alternative; int shift_alternative;
  int length_option; int mx_error_option; char reserved[8];
} QtqCode_T;
iconv_t QtqIconvOpen(QtqCode_T *to, QtqCode_T *from);
#endif
