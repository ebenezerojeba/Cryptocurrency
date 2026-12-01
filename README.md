# Cryptocurrency investment platform

In development. Not open to the public, and not ready for real money. Status and limits: [docs/ROADMAP.md](docs/ROADMAP.md). Design: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Run it on this computer

Needs Node 24 or newer and PostgreSQL installed. The project runs its own private database on port 54329 and does not touch any other.

First time:

```
npm install
npm run db:setup
npm run db:migrate
npm run db:generate
npm run demo
npm run local
```

Every time after that:

```
npm run local
```

|                               |                                                                     |
| ----------------------------- | ------------------------------------------------------------------- |
| Customer site                 | http://localhost:3000                                               |
| Administrator site            | http://127.0.0.1:3001 (use 127.0.0.1, not localhost)                |
| Sign-in details and 2FA codes | `npm run demo:code` in a second terminal                            |
| Emails the platform "sends"   | text files in `.local/mail`                                         |
| Stop                          | Ctrl+C, then `npm run db:stop` if you want the database stopped too |
| After changing code           | `npm run local -- --build`                                          |

`npm run demo` adds clearly labeled test data: seven administrators, a verified customer, one country, and a test coin on a simulated network. It works only on an empty development database.

## Try a deposit

1. Sign in as `customer@demo.invalid`, open Deposits, choose TEST, and create your address.
2. In a second terminal: `npm run dev:send -- <your address> 150000000` sends 1.5 test coins.
3. Watch the Deposits page: pending, confirming, then credited, in about 20 seconds.
4. Send `200000013` instead to see a deposit flagged by screening. Two compliance administrators must release it.

The addresses are fake. Never send real coins to them.

## Tests

|                    |                                                                                                      |
| ------------------ | ---------------------------------------------------------------------------------------------------- |
| `npm run check`    | Lint, types and all unit and database tests                                                          |
| `npm run test:e2e` | Browser tests (about 15 minutes, uses Microsoft Edge). Stop `npm run local` first if memory is short |
