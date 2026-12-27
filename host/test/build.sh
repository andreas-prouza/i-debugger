#!/bin/sh
# Compile the host program with the simulated IBM i for tests on Linux or macOS
cd "$(dirname "$0")" && mkdir -p out || exit 1
cc -std=gnu89 -Wall -Wextra -Wdeclaration-after-statement -Wno-unknown-pragmas -Wno-deprecated-declarations -DFIRST_ENTRIES=1 -g ${SANITIZE:+-fsanitize=address,undefined} \
   -Iinclude -include sys/select.h -Dmain=idbg_main -Dselect=fake_select -Dwrite=fake_write -Dmalloc=fake_malloc -Diconv=fake_iconv -c ../idbg.c -o out/idbg.o &&
cc -std=gnu99 -g ${SANITIZE:+-fsanitize=address,undefined} -Iinclude -D_GNU_SOURCE -c fake_api.c -o out/fake_api.o &&
cc ${SANITIZE:+-fsanitize=address,undefined} out/idbg.o out/fake_api.o -o out/idbg
