/** SQL routines of a user, and what IBM i 7.5 has made of them: the lines of the debug views */

export const SQL_FILE = `create table t (id integer);

create or replace procedure idbgdev.hard1 ( -- it's the "first" one; really
  inout p integer /* block 'comment */ , in q integer /* two
  lines */ )
language sql specific idbgdev.hard1 set option dbgview = *source
begin
  declare v varchar(500) default '';   -- don't; stop
  declare x integer default 0;
  -- it's before a statement
  set v = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb   ccccccccccccccccccccccccccccccccccccccccc  ddddddddddd';
  set x = p + q + 1 + 2 + 3 + 4 + 5 + 6 + 7 + 8 + 9 + 10 + 11 + 12 + 13 + 14 + 15 + 16
        + 17 + 18 + 19 + 20 + 21 + 22 + 23 + 24 + 25 + 26 + 27 + 28 -- isn't it long
        + 29 + 30 /* it's here */ + 31;
  if x != 3 then -- not three
    set x = -x;
  end if;
  set x = length(x'C1C2') + length('a''b') + 1.5e1 + .5;
  if x = 1 then
    if x = 2 then
      set x = 3;
    end if;
  else if x = 5 then set x = 6; end if;
  end if;
  begin atomic
    declare continue handler for sqlstate '42704' set x = 9;
    drop table qtemp.nothere;
  end;
  signal sqlstate '01H01' set message_text = 'warn; it';
  get diagnostics x = row_count;
  values x into p;
  prepare s1 from 'select 1 from sysibm.sysdummy1';
  goto fin;
  set x = 100;
  fin: set p = x;
  -- the last comment
end;

call idbgdev.hard1(1, 2);

-- the functions
create or replace function idbgdev.over (x integer) returns integer language sql specific idbgdev.over1 set option dbgview = *source
begin
  return x + 1;
end;
create or replace function idbgdev.over (x varchar(10)) returns integer language sql specific idbgdev.over2 set option dbgview = *source
begin
  declare r integer;
  set r = length(x);
  return r;
end;
CREATE OR REPLACE TRIGGER IDBGDEV.MAPTRG
AFTER UPDATE OF NAME ON IDBGDEV.MAPT
REFERENCING NEW AS N OLD AS O
FOR EACH ROW MODE DB2SQL
SET OPTION DBGVIEW = *SOURCE
WHEN (N.NAME <> O.NAME)
BEGIN
  DECLARE V_T INTEGER;
  SET V_T = 1;
  SET V_T = V_T + 1;
END;

`;

export const SQL_VIEWS = {
  HARD1: [
    "CREATE OR REPLACE PROCEDURE IDBGDEV . HARD1 ( -- it's the \"first\" one; really INOUT P INTEGER /* block 'comment */ , IN Q INTEGER /* two\n  lines */",
    "     ) LANGUAGE SQL SPECIFIC IDBGDEV . HARD1 SET OPTION DBGVIEW = * SOURCE",
    "BEGIN",
    "DECLARE V VARCHAR ( 500 ) DEFAULT '';",
    "DECLARE X INTEGER DEFAULT 0;",
    "SET V =",
    "     'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb   ccccccccccc",
    "SET X = P + Q + 1 + 2 + 3 + 4 + 5 + 6 + 7 + 8 + 9 + 10 + 11 + 12 + 13 + 14 + 15 + 16 + 17 + 18 + 19 + 20 + 21 + 22 + 23 + 24 + 25 + 26 + 27 + 28",
    "     -- isn't it long + 29 + 30 /* it's here */ + 31;",
    "IF X != 3",
    "THEN",
    "SET X = - X;",
    "END IF;",
    "SET X = LENGTH ( X'C1C2' ) + LENGTH ( 'a''b' ) + 1.5E1 + .5;",
    "IF X = 1",
    "THEN",
    "IF X = 2",
    "THEN",
    "SET X = 3;",
    "END IF;",
    "ELSE",
    "IF X = 5",
    "THEN",
    "SET X = 6;",
    "END IF;",
    "END IF;",
    "BEGIN",
    "ATOMIC",
    "DECLARE CONTINUE HANDLER FOR SQLSTATE '42704'",
    "SET X = 9;",
    "DROP TABLE QTEMP . NOTHERE;",
    "END;",
    "SIGNAL SQLSTATE '01H01' SET MESSAGE_TEXT = 'warn; it';",
    "GET DIAGNOSTICS X = ROW_COUNT;",
    "VALUES X INTO P;",
    "PREPARE S1 FROM 'select 1 from sysibm.sysdummy1';",
    "GOTO FIN;",
    "SET X = 100;",
    "FIN :",
    "SET P = X;",
    "END;",
  ],
  MAPTRG: [
    "CREATE OR REPLACE TRIGGER IDBGDEV . MAPTRG AFTER UPDATE OF NAME ON IDBGDEV . MAPT REFERENCING NEW AS N OLD AS O FOR EACH ROW",
    "WHEN ( N . NAME <> O . NAME )",
    "BEGIN",
    "DECLARE V_T INTEGER;",
    "SET SQLP_L3 . V_T = 1;",
    "SET SQLP_L3 . V_T = SQLP_L3 . V_T + 1;",
    "END;",
  ],
  OVER1: [
    "CREATE OR REPLACE FUNCTION IDBGDEV . OVER ( X INTEGER ) RETURNS INTEGER LANGUAGE SQL SPECIFIC IDBGDEV . OVER1 SET OPTION DBGVIEW = * SOURCE",
    "BEGIN",
    "RETURN X + 1;",
    "END;",
  ],
  OVER2: [
    "CREATE OR REPLACE FUNCTION IDBGDEV . OVER ( X VARCHAR ( 10 ) ) RETURNS INTEGER LANGUAGE SQL SPECIFIC IDBGDEV . OVER2 SET OPTION DBGVIEW = * SOURCE",
    "BEGIN",
    "DECLARE R INTEGER;",
    "SET R = LENGTH ( X );",
    "RETURN R;",
    "END;",
  ],
};
