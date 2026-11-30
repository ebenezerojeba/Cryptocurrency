drop database if exists s; create database s;
\c s
do $$declare r text;begin foreach r in array array['ledger_owner','app','adminapp','signer'] loop
 if not exists(select 1 from pg_roles where rolname=r) then execute format('create role %I login',r);end if;end loop;end$$;
create table account(id int primary key, owner int, unit text not null, kind text not null, normal int not null check(normal in(1,-1)), balance numeric(78,0) not null default 0 check(balance>=0));
create table chain_event(id int primary key, unit text, network text, txid text, idx int, amount numeric(78,0) check(amount>0), account_id int references account, confirmed bool, unique(network,txid,idx));
create table ltx(id bigserial primary key, idem text unique not null, kind text not null, chain_event_id int unique references chain_event);
create table entry(id bigserial primary key, ltx bigint not null references ltx, account int not null references account, amount numeric(78,0) not null check(amount<>0));
create index on entry(ltx); create index on entry(account);
create table rule(kind text, acct text, sgn int, primary key(kind,acct,sgn));
insert into rule values('DEPOSIT','CUSTODY',1),('DEPOSIT','AVAILABLE',-1),('HOLD','AVAILABLE',1),('HOLD','WD_HOLD',-1);
create function immut() returns trigger language plpgsql as $$begin raise exception 'ledger is append-only';end$$;
create trigger t1 before update or delete on entry for each row execute function immut();
create trigger t1t before truncate on entry for each statement execute function immut();
create trigger t2 before update or delete on ltx for each row execute function immut();
create function bal() returns trigger language plpgsql as $$
declare k text; a account; begin
 select kind into k from ltx where id=new.ltx; select * into a from account where id=new.account;
 if not exists(select 1 from rule where kind=k and acct=a.kind and sgn=sign(new.amount)) then raise exception 'flow not allowed: % %',k,a.kind;end if;
 update account set balance=balance+new.amount*normal where id=new.account; return new; end$$;
create trigger t3 after insert on entry for each row execute function bal();
create function zero() returns trigger language plpgsql security definer set search_path=public as $$
declare t bigint; e chain_event; begin
 if tg_table_name='ltx' then t:=(to_jsonb(new)->>'id')::bigint; else t:=(to_jsonb(new)->>'ltx')::bigint; end if;
 if (select count(*) from entry where ltx=t)<2 or exists(select 1 from entry x join account a on a.id=x.account where ltx=t group by unit having sum(amount)<>0) then raise exception 'unbalanced';end if;
 if (select kind from ltx where id=t)='DEPOSIT' then
  select c.* into e from chain_event c join ltx l on l.chain_event_id=c.id where l.id=t;
  if e.id is null or not e.confirmed or (select sum(-amount) from entry where ltx=t and account=e.account_id) is distinct from e.amount then raise exception 'deposit not backed by confirmed chain event';end if;
 end if; return null; end$$;
create constraint trigger t4 after insert on entry deferrable initially deferred for each row execute function zero();
create constraint trigger t5 after insert on ltx deferrable initially deferred for each row execute function zero();
create function post(p_idem text,p_kind text,p_ev int,p_e jsonb) returns bigint language plpgsql security definer set search_path=public as $$
declare t bigint; begin
 insert into ltx(idem,kind,chain_event_id) values(p_idem,p_kind,p_ev) on conflict(idem) do nothing returning id into t;
 if t is null then select id into t from ltx where idem=p_idem; return t; end if;
 perform 1 from account where id in(select (x->>'a')::int from jsonb_array_elements(p_e) x) order by id for update;
 insert into entry(ltx,account,amount) select t,(x->>'a')::int,(x->>'v')::numeric from jsonb_array_elements(p_e) x order by (x->>'a')::int;
 return t; end$$;
create table control(scope text primary key, enabled bool not null);
create table wd(id int primary key, unit text, approved bool, exec_key uuid unique);
create table claimlog(wd int primary key, after_freeze bool);
create table gate(id int primary key); insert into gate values(1);
-- variant A: row share lock
create function claim_row(p int) returns bool language plpgsql security definer set search_path=public as $$
begin
 perform 1 from control order by scope for share;
 if exists(select 1 from control where not enabled) then return false;end if;
 perform pg_sleep(0.003);
 update wd set exec_key=gen_random_uuid() where id=p and approved and exec_key is null; if not found then return false;end if;
 insert into claimlog values(p,exists(select 1 from control where not enabled)); return true; end$$;
-- variant B: advisory lock (fair heavyweight queue)
create function claim_adv(p int) returns bool language plpgsql security definer set search_path=public as $$
begin
 perform pg_advisory_xact_lock_shared(42);
 if exists(select 1 from control where not enabled) then return false;end if;
 perform pg_sleep(0.003);
 update wd set exec_key=gen_random_uuid() where id=p and approved and exec_key is null; if not found then return false;end if;
 insert into claimlog values(p,exists(select 1 from control where not enabled)); return true; end$$;
insert into control values('GLOBAL',true),('UNIT:BTC',true);
insert into wd select g,'BTC',g%10<>0 from generate_series(1,200000) g;
insert into account(id,owner,unit,kind,normal) values(1,null,'BTC','CUSTODY',1),(2,7,'BTC','AVAILABLE',-1),(3,7,'BTC','WD_HOLD',-1),(4,8,'BTC','AVAILABLE',-1);
insert into chain_event values(1,'BTC','bitcoin','aa',0,1000,2,true),(2,'BTC','bitcoin','bb',0,500,2,false);
grant usage,create on schema public to ledger_owner;
do $$declare r text;begin
 foreach r in array array['account','chain_event','ltx','entry','rule','control','wd','claimlog'] loop execute format('alter table %I owner to ledger_owner',r);end loop;
 foreach r in array array['post','claim_row','claim_adv','bal','zero','immut'] loop execute format('alter function %I owner to ledger_owner',r);end loop;end$$;
revoke all on function post,claim_row,claim_adv from public;
grant execute on function post to app; grant execute on function claim_row,claim_adv to signer;
grant select on account,entry,ltx to app,adminapp;
