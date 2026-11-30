cd "$(dirname "$0")"; export PATH="$PATH:/c/Program Files/PostgreSQL/19/bin" PGHOST=127.0.0.1 PGPORT=5544
psql -q -U spike -d postgres -v ON_ERROR_STOP=1 -f spike.sql && echo "schema ok"
sql() { psql -U "$1" -d s -Atqc "$2" 2>&1 | head -1; }
q() { echo "[$1] $(sql "$2" "$3")"; }
dep() { echo "select post('$1','DEPOSIT',$2,'[{\"a\":1,\"v\":$3},{\"a\":2,\"v\":-$3}]')"; }
hold() { echo "select post('$1','HOLD',null,'[{\"a\":2,\"v\":$2},{\"a\":$3,\"v\":-$4}]')"; }
q "real deposit" app "$(dep d1 1 1000)"
q "replay same key" app "$(dep d1 1 1000)"
q "same chain tx, new key" app "$(dep d1b 1 1000)"
q "unconfirmed" app "$(dep d2 2 500)"
q "no chain event" app "$(dep d3 null 500)"
q "unbalanced" app "$(hold x1 10 3 11)"
q "customer to customer" app "$(hold x2 10 4 10)"
q "admin sets balance" adminapp "update account set balance=999999 where id=2"
q "app direct entry" app "insert into entry(ltx,account,amount) values(1,2,-5)"
q "superuser edits entry" spike "update entry set amount=1"
q "superuser truncates" spike "truncate entry"
q "admin posts ledger" adminapp "$(dep d9 1 1000)"
q "app claims execution" app "select claim_adv(1)"
q "balance after attacks" app "select balance from account where id=2"
echo "--- overspend race"
cat > over.sql <<'E'
select post(gen_random_uuid()::text,'HOLD',null,'[{"a":2,"v":30},{"a":3,"v":-30}]');
E
pgbench -n -U app -c 40 -j 4 -t 5 -f over.sql s > over.log 2>&1
grep -E 'actually processed' over.log; echo "rejected: $(grep -c 'violates check' over.log)"
q "available" app "select balance from account where id=2"
q "held" app "select balance from account where id=3"
q "ledger sum / drifted accounts" app "select (select sum(amount) from entry)||' / '||(select count(*) from account a where balance<>coalesce((select sum(amount)*a.normal from entry where account=a.id),0))"
for v in row adv; do
  echo "--- freeze race: $v"
  sql spike "update control set enabled=true; delete from claimlog; update wd set exec_key=null where exec_key is not null"
  printf '\\set k random(1,200000)\nselect claim_%s(:k);\n' $v > cl.sql
  pgbench -n -U signer -c 30 -j 4 -T 14 -f cl.sql s > cl.log 2>&1 &
  sleep 5
  t0=$(date +%s%3N)
  if [ $v = adv ]; then X="begin; select pg_advisory_xact_lock(42); update control set enabled=false where scope='GLOBAL'; commit"; else X="update control set enabled=false where scope='GLOBAL'"; fi
  sql spike "set statement_timeout='25s'; $X"
  echo "freeze latency ms: $(( $(date +%s%3N) - t0 ))"
  echo "claims at freeze: $(sql spike 'select count(*) from claimlog')"
  wait
  echo "claims at end:    $(sql spike 'select count(*) from claimlog')"
  q "claimed while frozen / unapproved claimed" spike "select (select count(*) from claimlog where after_freeze)||' / '||(select count(*) from wd where exec_key is not null and not approved)"
  grep -E 'ERROR|aborted' cl.log | sort | uniq -c | head -2
done
