cd "$(dirname "$0")"; export PATH="$PATH:/c/Program Files/PostgreSQL/19/bin" PGHOST=127.0.0.1 PGPORT=5544
sql() { psql -U "$1" -d s -Atqc "$2" 2>&1; }
psql -U spike -d s -Atqc "alter table claimlog add column if not exists at timestamptz default clock_timestamp()"
cat > fr_row.sql <<'E'
select clock_timestamp() t0 \gset
update control set enabled=false where scope='GLOBAL';
select 'server freeze wait ms: '||round(extract(epoch from clock_timestamp()-:'t0')*1000);
select clock_timestamp() t1 \gset
select 'claims recorded >50ms after freeze request: '||count(*)||', last at +ms '||coalesce(round(extract(epoch from max(at)-:'t0')*1000)::text,'-') from claimlog where at > :'t0'::timestamptz + interval '50ms';
E
cat > fr_adv.sql <<'E'
select clock_timestamp() t0 \gset
begin;
select pg_advisory_xact_lock(42);
update control set enabled=false where scope='GLOBAL';
commit;
select 'server freeze wait ms: '||round(extract(epoch from clock_timestamp()-:'t0')*1000);
select 'claims recorded >50ms after freeze request: '||count(*)||', last at +ms '||coalesce(round(extract(epoch from max(at)-:'t0')*1000)::text,'-') from claimlog where at > :'t0'::timestamptz + interval '50ms';
E
for v in row adv row adv; do
  sql spike "update control set enabled=true; delete from claimlog; update wd set exec_key=null where exec_key is not null" >/dev/null
  printf '\\set k random(1,200000)\nselect claim_%s(:k);\n' $v > cl.sql
  pgbench -n -U signer -c 30 -j 4 -T 10 -P 2 -f cl.sql s > cl.log 2>&1 &
  P=$!; sleep 3; echo "== $v"
  psql -U spike -d s -Atq -f fr_$v.sql 2>&1
  wait $P; echo "claims while frozen: $(sql spike 'select count(*) from claimlog where after_freeze')"; grep progress cl.log | cut -c1-60; grep -iE 'ERROR|aborted' cl.log | sort | uniq -c | head -2
done
