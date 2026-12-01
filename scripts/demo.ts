// DEVELOPMENT ONLY. Fills an empty local database with clearly labeled TEST data so the platform can be tried.
//   npm run demo          create the data and print the sign-in details
//   npm run demo:code     print the current 6-digit codes of the demo administrators
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import * as OTPAuth from "otpauth";
import pg from "pg";
import { encrypt, hashPassword } from "../packages/auth/src/crypto.ts";

const root = resolve(import.meta.dirname, "..");
process.loadEnvFile(`${root}/.env`);
const file = process.env.DEMO_FILE ?? `${root}/.local/demo.json`;

interface Demo {
  password: string;
  admins: { email: string; role: string; secret: string }[];
  customer: string;
}
function print(d: Demo): void {
  console.log(`\nTEST DATA. Password for every account: ${d.password}\n`);
  console.log(`Customer       http://localhost:3000    ${d.customer}`);
  console.log("Administrators http://127.0.0.1:3001    (each needs a 6-digit code; a code works once)");
  for (const a of d.admins) {
    const totp = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(a.secret) });
    console.log(`  ${a.email.padEnd(28)} ${a.role.padEnd(12)} code now: ${totp.generate()}   key: ${a.secret}`);
  }
  console.log("\nCodes change every 30 seconds: npm run demo:code. Or add the keys to an authenticator app.");
}

if (process.argv[2] === "code") {
  print(JSON.parse(readFileSync(file, "utf8")));
} else {
  const url = new URL(process.env.DATABASE_URL_MIGRATE ?? "");
  if (process.env.APP_ENV !== "development" || url.hostname !== "127.0.0.1") {
    throw new Error("Demo data is allowed only in development, on a database on this computer");
  }
  const c = new pg.Client({ connectionString: url.toString() });
  await c.connect();
  try {
    await c.query("begin");
    const env = (await c.query("select name from platform_environment")).rows[0]?.name;
    if (env !== "development") throw new Error("This database is not a development database");
    const used = await c.query("select 1 from users union all select 1 from admin_users limit 1");
    if (used.rowCount) throw new Error("The database already has accounts. Demo data is added only to an empty one");

    const demo: Demo = {
      password: `demo-${randomBytes(9).toString("base64url")}`,
      admins: [],
      customer: "customer@demo.invalid",
    };
    const hash = await hashPassword(demo.password);
    const key = Buffer.from(process.env.FIELD_ENCRYPTION_KEY_ADMIN ?? "", "hex");
    const id = async (text: string, params: unknown[]) => (await c.query(text, params)).rows[0].id as string;
    for (const [role, count] of [
      ["SUPER_ADMIN", 3],
      ["COMPLIANCE", 2],
      ["FINANCE", 2],
      ["WITHDRAWAL_APPROVER", 2],
    ] as const) {
      for (let i = 1; i <= count; i++) {
        const email = `${role.toLowerCase().replaceAll("_", "")}${i}@demo.invalid`;
        const secret = new OTPAuth.Secret({ size: 20 }).base32;
        const a = await id("insert into admin_users(email,name,status) values ($1,'TEST','ACTIVE') returning id", [
          email,
        ]);
        await c.query("insert into admin_user_roles values ($1,$2)", [a, role]);
        await c.query("insert into admin_credentials values ($1,$2,$3,0)", [
          a,
          hash,
          encrypt(key, `admin-totp:${a}`, secret),
        ]);
        demo.admins.push({ email, role, secret });
      }
    }
    await c.query(
      `update jurisdictions set registration_enabled = true, legal_evidence = 'TEST DATA, not legal evidence',
         deposits_enabled = true, deposits_evidence = 'TEST DATA, not legal evidence' where code = 'GB'`,
    );
    for (const kind of ["TERMS", "RISK", "PRIVACY"]) {
      await c.query(
        "insert into legal_documents(kind,jurisdiction,version,body,published_at) values ($1,'GB',1,'TEST DATA. This is not a real legal document.',now())",
        [kind],
      );
    }
    const asset = await id(
      "insert into assets(symbol,name,active) values ('TEST','Test coin (no value)',true) returning id",
      [],
    );
    const network = await id(
      "insert into networks(code,name,family,chain_id,is_test,active) values ('SIMULATED','Simulated network','EVM',1337,true,true) returning id",
      [],
    );
    const vault = await id(
      "insert into custody_vaults(provider,external_ref,kind,label) values ('SANDBOX','demo','CUSTOMER','TEST vault') returning id",
      [],
    );
    await c.query(
      "insert into asset_networks(asset_id,network_id,decimals,required_confirmations,min_deposit,vault_id,deposits_enabled,withdrawals_enabled,min_withdrawal,withdrawal_fee,high_value,hourly_limit) values ($1,$2,8,3,1000000,$3,true,true,1000000,100000,100000000,1000000000000)",
      [asset, network, vault],
    );
    const user = await id("insert into users(email,email_verified_at) values ($1,now()) returning id", [demo.customer]);
    await c.query("insert into user_credentials(user_id,password_hash) values ($1,$2)", [user, hash]);
    await c.query("insert into user_profiles values ($1,'Test','Customer','1990-01-01','+442079460018','GB','UTC')", [
      user,
    ]);
    await c.query(
      "insert into kyc_records(user_id,provider,provider_ref,status,result_version,documents,expires_at) values ($1,'SANDBOX','demo','APPROVED',1,'{PASSPORT,PROOF_OF_ADDRESS}','2040-01-01')",
      [user],
    );
    mkdirSync(resolve(file, ".."), { recursive: true });
    writeFileSync(file, JSON.stringify(demo, null, 2));
    await c.query("commit");

    if (!process.env.DEMO_FILE) {
      const text = readFileSync(`${root}/.env`, "utf8");
      for (const [name, value] of Object.entries({
        RPC_URL_SIMULATED: "http://127.0.0.1:8545",
        VERIFIER_RPC_URL_SIMULATED: "http://127.0.0.1:8545",
        CUSTODY_PROVIDER: "SANDBOX",
        CUSTODY_SANDBOX_NODE: "http://127.0.0.1:8545",
        AML_PROVIDER: "SANDBOX",
        MARKET_DATA: "off",
      })) {
        if (!new RegExp(`^${name}=`, "m").test(text)) appendFileSync(`${root}/.env`, `${name}=${value}\n`);
      }
    }
    print(demo);
    if (!existsSync(`${root}/apps/web/.next/BUILD_ID`)) console.log("\nNext: npm run local");
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally {
    await c.end();
  }
}
