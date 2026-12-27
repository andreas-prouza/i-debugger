/* Part of idbg.c: the programs, service programs and files that the debugged programs use */

#define BOUND_SPACE  "IDBGBOUND QTEMP     "
#define FIELDS_SPACE "IDBGFIELDSQTEMP     "
#define MAX_PROGRAMS 500
#define CALLED_TIME  5      /* seconds for one command CALLED: each program takes some time */

/* Library list of the debugged job, 11 bytes per library. Returns the number of libraries, the caller releases it. */
static int read_library_list(char **list)
{
  char         qualified[26];
  int          size = 80 + 300 * 11;
  int          count;
  char        *buffer = (char *) calloc(1, (size_t) size);
  error_code_t ec;

  *list = buffer;
  if (buffer == NULL || api_job(qualified) != 0)
    return 0;
  init_error(&ec);
  QUSRJOBI(buffer, &size, "JOBI0700", qualified, "                ", &ec);
  if (ec.available > 0)
    return 0;
  /* System part, product libraries, current library, user part */
  count = get_int(buffer + 64) + get_int(buffer + 68) + get_int(buffer + 72) + get_int(buffer + 76);
  memmove(buffer, buffer + 80, (size_t) (size - 80));
  return count < 300 ? count : 300;
}

/*
 * The library of an object, both with 10 characters. *LIBL and the like: search the list of read_library_list.
 * NULL = not found.
 */
static const char *find_library(const char *name, const char *lib, const char *type, const char *libraries, int count)
{
  char         receiver[90];
  char         qualified[20];
  int          size = (int) sizeof(receiver);
  int          i;
  error_code_t ec;

  /* *LIBL: for a service program, IBM i returns zero bytes (seen on 7.5) */
  if (lib[0] != '\0' && lib[0] != ' ' && lib[0] != '*')
    return lib;
  memcpy(qualified, name, 10);
  for (i = 0; i < count; i++) {
    memcpy(qualified + 10, libraries + i * 11, 10);
    init_error(&ec);
    QUSROBJD(receiver, &size, "OBJD0100", qualified, (char *) type, &ec);
    if (ec.available == 0)
      return libraries + i * 11;
  }
  return NULL;
}

/* A user space in QTEMP for the lists of the APIs. NULL = error, there is a message */
static char *create_space(char *name, char **space)
{
  int          size = 65536;
  error_code_t ec;

  if (*space != NULL)
    return *space;
  init_error(&ec);
  QUSCRTUS(name, "IDBG      ", &size, "\0", "*EXCLUDE  ",
           "i-debugger: list                                  ", "*YES      ", &ec);
  if (ec.available == 0)
    QUSPTRUS(name, space, &ec);
  if (ec.available > 0) {
    log_api_error("The objects that the program uses can't be listed", &ec);
    *space = NULL;
  }
  return *space;
}

/* List of a user space with the service programs a program is bound to. NULL = none, or it is no ILE program */
static const char *list_bound(const program_t *program)
{
  static char *space = NULL;
  char         qualified[20];
  error_code_t ec;

  if (create_space(BOUND_SPACE, &space) == NULL)
    return NULL;
  to_api(qualified, program->pgm, 10);
  to_api(qualified + 10, program->lib, 10);
  init_error(&ec);
  if (strcmp(program->type, "*SRVPGM") == 0)
    QBNLSPGM(BOUND_SPACE, "SPGL0200", qualified, &ec);
  else
    QBNLPGMI(BOUND_SPACE, "PGML0200", qualified, &ec);
  return ec.available == 0 ? space : NULL;
}

/* Add a program that a known one uses. Returns 0 if there are too many */
static int add_used_program(const char *name, const char *lib, const char *type)
{
  char pgm[11];
  char library[11];

  from_api(pgm, name, 10);
  from_api(library, lib, 10);
  if (pgm[0] == '\0' || strcmp(library, "QSYS") == 0)       /* runtime of the languages, and commands */
    return 1;
  if (g_program_count >= MAX_PROGRAMS) {
    send_log("", "There are too many programs. Add those you want to debug to the debug configuration");
    return 0;
  }
  add_program(pgm, library, type, 1);
  return 1;
}

/* The answer of BOUND and CALLED: number of new views, and is there more to search? */
static void send_added(int id, int before, int is_more)
{
  line_t line;

  load_views();
  begin(&line, "R", id);
  put(&line, "OK");
  put_int(&line, g_view_count - before);
  put_int(&line, is_more);
  send_line(&line);
}

/*
 * BOUND: add the service programs the known programs are bound to, and those these are bound to. Without a
 * library, they are searched in the library list of the debugged job. A program is only looked at once.
 */
static void cmd_bound(int id)
{
  char *libraries;
  int   library_count = read_library_list(&libraries);
  int   is_room = 1;
  int   i;
  int   k;
  int   before = g_view_count;

  for (i = 0; i < g_program_count && is_room; i++) {
    program_t   program = g_programs[i];        /* a handler can add programs and move the list */
    const char *list;

    if (program.bound)
      continue;
    g_programs[i].bound = 1;
    list = list_bound(&program);
    for (k = 0; list != NULL && k < get_int(list + 132) && is_room; k++) {
      const char *entry = list + get_int(list + 124) + k * get_int(list + 136);
      const char *lib = find_library(entry + 20, entry + 30, "*SRVPGM   ", libraries, library_count);
      if (lib != NULL)
        is_room = add_used_program(entry + 20, lib, "*SRVPGM");
    }
  }
  free(libraries);
  send_added(id, before, 0);
}

/* An object that a program uses, from the output file of DSPPGMREF. Names with 10 characters */
typedef struct {
  char name[10];
  char lib[10];
  char type[10];
  char format[10];      /* record format of a file */
} reference_t;

/*
 * The objects that a program uses. No API returns them, only DSPPGMREF. Returns their number, the caller releases
 * the list. The output file has another name in a handler, because that can interrupt this.
 */
static int read_references(const program_t *program, reference_t **list)
{
  static int   depth = 0;
  char         command[200];
  char         name[32];
  char         record[200];
  char         owner[20];
  int          count = 0;
  int          capacity = 0;
  _RFILE      *file;
  error_code_t ec;

  *list = NULL;
  to_api(owner, program->lib, 10);
  to_api(owner + 10, program->pgm, 10);
  depth++;
  sprintf(name, "QTEMP/IDBGREF%d", depth);
  sprintf(command, "DSPPGMREF PGM(%.10s/%.10s) OUTPUT(*OUTFILE) OBJTYPE(%.10s) OUTFILE(%s)", program->lib, program->pgm, program->type, name);
  if (run_cl(command, &ec) == 0 && (file = _Ropen(name, "rr")) != NULL) {
    for (;;) {
      memset(record, ' ', sizeof(record));
      if (_Rreadn(file, record, sizeof(record), __DFT)->num_bytes <= 0)
        break;
      /* Fields of QADSPPGM: WHLIB, WHPNAM, WHFNAM (88), WHLNAM (99), WHRFNM (126), WHOTYP (155) */
      if (memcmp(record, owner, 20) != 0 || record[88] == ' ' || record[88] == '&' || record[88] == '*')
        continue;               /* the name is in a variable */
      if (count >= capacity) {
        void *grown;
        capacity = 2 * capacity + 50;
        grown = realloc(*list, capacity * sizeof(reference_t));
        if (grown == NULL)
          break;
        *list = (reference_t *) grown;
      }
      memcpy((*list)[count].name, record + 88, 10);
      memcpy((*list)[count].lib, record + 99, 10);
      memcpy((*list)[count].format, record + 126, 10);
      memcpy((*list)[count].type, record + 155, 10);
      count++;
    }
    _Rclose(file);
  }
  depth--;
  return count;
}

/*
 * CALLED: add the programs that the known programs call, but not yet those that these call. The answer tells if there
 * are programs that were not looked at so far: then the client can send it again.
 */
static void cmd_called(int id)
{
  char  *libraries;
  int    library_count = read_library_list(&libraries);
  int    is_room = 1;
  int    is_more = 0;
  int    i;
  int    k;
  int    known = g_program_count;
  int    before = g_view_count;
  time_t start = time(NULL);

  for (i = 0; i < known && is_room && time(NULL) - start < CALLED_TIME; i++) {
    program_t    program = g_programs[i];
    reference_t *references;
    int          count;

    if (program.called)
      continue;
    g_programs[i].called = 1;
    count = read_references(&program, &references);
    for (k = 0; k < count && is_room; k++) {
      const char *lib = memcmp(references[k].type, "*PGM      ", 10) != 0 ? NULL
                      : find_library(references[k].name, references[k].lib, "*PGM      ", libraries, library_count);
      if (lib != NULL)
        is_room = add_used_program(references[k].name, lib, "*PGM");
    }
    free(references);
  }
  free(libraries);
  for (i = 0; i < g_program_count && is_room; i++)
    is_more |= !g_programs[i].called;
  send_added(id, before, is_more);
}

/*
 * FIELDS view: names of the fields in the files that the program of a view uses, one data line for each. The
 * variables of an OPM program are in no list, and those of a file are not in its source.
 */
static void cmd_fields(int id, char f[][MAX_FIELD])
{
  static char *space = NULL;
  char        *libraries;
  int          library_count;
  int          index;
  int          count;
  int          i;
  int          k;
  program_t    program;
  reference_t *references;
  error_code_t ec;

  if (!valid_view(id, f[2], &index))
    return;
  if (create_space(FIELDS_SPACE, &space) == NULL) {
    send_error(id, "", "There is no user space");
    return;
  }
  library_count = read_library_list(&libraries);
  memset(&program, 0, sizeof(program));
  strcpy(program.pgm, g_views[index].pgm);
  strcpy(program.lib, g_views[index].lib);
  strcpy(program.type, g_views[index].type);
  count = read_references(&program, &references);
  for (i = 0; i < count; i++) {
    char        qualified[20];
    const char *lib = memcmp(references[i].type, "*FILE     ", 10) != 0 ? NULL
                    : find_library(references[i].name, references[i].lib, "*FILE     ", libraries, library_count);
    if (lib == NULL)
      continue;
    memcpy(qualified, references[i].name, 10);
    memcpy(qualified + 10, lib, 10);
    init_error(&ec);
    QUSLFLD(FIELDS_SPACE, "FLDL0100", qualified, references[i].format[0] == ' ' ? "*FIRST    " : references[i].format, "0", &ec);
    if (ec.available > 0)
      log_api_error("The fields of a file can't be listed", &ec);
    for (k = 0; ec.available == 0 && k < get_int(space + 132); k++) {
      char   name[11];
      line_t line;
      from_api(name, space + get_int(space + 124) + k * get_int(space + 136), 10);
      begin(&line, "D", id);
      put(&line, name);
      send_line(&line);
    }
  }
  free(references);
  free(libraries);
  send_ok(id);
}

/*
 * MEMBER library file member: the lines of a source member, for the copybooks of an OPM program: they are in no view.
 * Without a library, it is searched in the library list of the debugged job.
 */
static void cmd_member(int id, char f[][MAX_FIELD])
{
  char    name[40];
  char    record[512];
  char   *libraries = NULL;
  int     count = f[2][0] == '\0' ? read_library_list(&libraries) : 1;
  int     i;
  int     length;
  _RFILE *file = NULL;
  line_t  line;

  for (i = 0; i < count && file == NULL; i++) {
    char library[11];
    if (libraries != NULL)
      from_api(library, libraries + i * 11, 10);
    else
      sprintf(library, "%.10s", f[2]);
    sprintf(name, "%s/%.10s(%.10s)", library, f[3], f[4]);
    file = _Ropen(name, "rr");
  }
  free(libraries);
  if (file == NULL) {
    send_error(id, "", "The source member was not found");
    return;
  }
  while ((length = _Rreadn(file, record, sizeof(record) - 1, __DFT)->num_bytes) > 0) {
    /* Sequence number and date are the first 12 bytes */
    while (length > 12 && record[length - 1] == ' ')
      length--;
    record[length] = '\0';
    begin(&line, "D", id);
    put(&line, length > 12 ? record + 12 : "");
    send_line(&line);
  }
  _Rclose(file);
  send_ok(id);
}
