/**
 * Drafts offered on the administrator's Content page. Nothing here is shown to customers until someone requests it
 * and a second person approves it. Help articles describe how this platform works today; review them whenever a
 * phase changes that behaviour. Academy articles are general education and promise nothing about returns.
 */
export interface Draft {
  section: "HELP" | "ACADEMY";
  topic: string;
  slug: string;
  title: string;
  summary: string;
  body: string;
}

export const DRAFTS: Draft[] = [
  // ---------- help centre ----------
  {
    section: "HELP",
    topic: "ACCOUNT",
    slug: "before-you-deposit",
    title: "What to do before your first deposit",
    summary: "Verify your email address, turn on two-factor authentication and verify your identity.",
    body: `Three things are needed before you can deposit or withdraw.

- Verify your email address from the link we send when you register.
- Turn on two-factor authentication under Security. You will need an authenticator app on your phone.
- Verify your identity under Identity.

Save the recovery codes shown when you turn on two-factor authentication. They are the only way back into your account if you lose your phone.

## Where we accept customers

Registration opens one country at a time. If your country is not listed when you register, we cannot accept customers there yet.`,
  },
  {
    section: "HELP",
    topic: "DEPOSITS",
    slug: "deposit-network",
    title: "Choosing the right network for a deposit",
    summary: "Each asset has its own address on each network. Send only the asset and network shown.",
    body: `Your deposit address belongs to one asset on one network. The same coin can exist on several networks, and an address on one network does not receive coins sent on another.

- Check that the asset and the network in your wallet match the ones shown on the Deposits page.
- Send a small amount first if you have not used the address before.
- Coins sent on a different network, or a different asset, may not be recoverable.

## When a deposit is credited

A deposit is credited after the network has confirmed it the number of times shown on the Deposits page. Until then it is listed as waiting. Some deposits are held for a manual check before they are credited. You will be notified when that happens.`,
  },
  {
    section: "HELP",
    topic: "WITHDRAWALS",
    slug: "how-withdrawals-work",
    title: "How withdrawals are reviewed",
    summary: "Every withdrawal is checked by a person before it is sent. Large ones are checked by two.",
    body: `Every withdrawal request is reviewed by a member of staff before anything is sent. Large withdrawals need a second, independent approval. The amount is reserved while the request is reviewed, and returned to your available balance if the request is rejected or you cancel it.

## Addresses you can withdraw to

You can withdraw only to addresses saved in your address book. Adding an address asks you to confirm it is you first, with your two-factor code.

## Why a withdrawal can be delayed

- You changed a security setting, such as your password or two-factor authentication, in the last 24 hours.
- You locked withdrawals yourself under Security.
- Withdrawals of that asset or network are paused. The page says so, and why.

Once a withdrawal is sent it cannot be recalled. Check the address before you request it.`,
  },
  {
    section: "HELP",
    topic: "SECURITY",
    slug: "protect-your-account",
    title: "Protecting your account",
    summary: "What we will never ask for, and what to do if you think someone else has access.",
    body: `We will never ask for your password, your two-factor codes, your recovery codes or a recovery phrase, by email, phone, chat or in a support reply. Anyone who asks is not us.

## If you think someone else has access

- Lock withdrawals at once under Security. You can lock them for 24 hours, 3 days or 7 days.
- Change your password. This signs out your other sessions, and pauses withdrawals for 24 hours.
- Check the devices and sign-ins listed under Security, and remove any you do not recognise.
- Open a support request so we can look at the account with you.

## Good habits

- Use a password you use nowhere else.
- Keep your recovery codes offline, somewhere safe.
- Check the address bar before you sign in.`,
  },
  {
    section: "HELP",
    topic: "DOCUMENTS",
    slug: "statements-and-receipts",
    title: "Statements and receipts",
    summary: "Download statements and receipts made from the verified ledger.",
    body: `Under Documents you can download an account statement for any period of up to one year, as a PDF, and your transactions as a spreadsheet file. Deposits and withdrawals each have a receipt.

Documents are made from the platform's ledger after it has been checked. If the latest check is missing or found a problem, no documents are produced until it is resolved, so a document never shows figures that were not verified.

Amounts are stated in each asset. Documents do not convert them to other currencies.`,
  },
  {
    section: "HELP",
    topic: "IDENTITY",
    slug: "identity-verification",
    title: "Verifying your identity",
    summary: "Why we verify identity, and what happens after you submit.",
    body: `We must verify the identity of every customer before they deposit or withdraw. The law requires this in the countries where we operate, and it protects your account from being opened in your name by someone else.

After you submit, the Identity page shows the status. Some results are checked by a member of staff before a decision is made. We email you when a decision is made, and tell you what to do if anything more is needed.`,
  },

  // ---------- academy ----------
  {
    section: "ACADEMY",
    topic: "BEGINNER",
    slug: "what-is-cryptocurrency",
    title: "What is a cryptocurrency?",
    summary: "A plain introduction: what a cryptocurrency is, and what it is not.",
    body: `A cryptocurrency is a digital asset recorded on a shared ledger called a blockchain. Instead of a bank keeping the record, many independent computers keep copies and agree on every change.

## What gives it value

A cryptocurrency has no value set by a government. Its price is whatever buyers and sellers agree, and it can rise or fall sharply, sometimes within hours.

## What it is not

- It is not a bank deposit. It is not protected by deposit insurance schemes.
- It is not a promise of income. Nothing guarantees that a coin will keep its value.
- A transfer cannot be reversed by anyone once it is confirmed.

Only put in money you could lose without harm to your everyday life.`,
  },
  {
    section: "ACADEMY",
    topic: "BITCOIN",
    slug: "bitcoin-basics",
    title: "Bitcoin basics",
    summary: "How Bitcoin works, what a confirmation is, and why transfers take time.",
    body: `Bitcoin was the first cryptocurrency, launched in 2009. Its supply is limited by its rules to 21 million coins.

## How a transfer works

A transfer is broadcast to the network and collected into a block by miners, who compete to add the next block. A new block is added roughly every ten minutes on average. Each block added after the one holding your transfer is one more confirmation, and makes the transfer harder to undo.

## Fees

Every transfer pays a fee to the network. Fees rise when the network is busy, and do not depend on the amount sent.

## Addresses

A Bitcoin address is a string of letters and numbers. Always copy and paste it, and check the first and last characters before sending.`,
  },
  {
    section: "ACADEMY",
    topic: "ETHEREUM",
    slug: "ethereum-basics",
    title: "Ethereum basics",
    summary: "Ether, tokens, gas fees, and the many networks that use Ethereum addresses.",
    body: `Ethereum is a blockchain that runs programs called smart contracts. Its own currency is ether (ETH). Many other tokens, such as some stablecoins, are issued on it.

## Gas fees

Every transaction pays a fee, called gas, in ether. The fee depends on how busy the network is and how complex the transaction is.

## One address format, many networks

Several other networks use the same address format as Ethereum. An address that looks right can still be on the wrong network. Coins sent on the wrong network may be lost. Always check both the token and the network before sending.`,
  },
  {
    section: "ACADEMY",
    topic: "WALLETS",
    slug: "wallets-explained",
    title: "Wallets and custody explained",
    summary: "The difference between holding your own keys and a custodial account.",
    body: `A wallet holds the keys that control coins on a blockchain. Whoever holds the keys controls the coins.

## Self-custody

In your own wallet, you hold the keys, usually backed up as a recovery phrase of 12 or 24 words. Nobody can recover them for you. Anyone who sees the phrase can take everything.

## Custodial accounts

On a custodial platform, like this one, the platform holds the coins for you and keeps a record of what each customer owns. You rely on the platform's security and honesty, so check what it publishes about how it holds customer assets.

## Never share a recovery phrase

No genuine service, including ours, will ever ask for your recovery phrase.`,
  },
  {
    section: "ACADEMY",
    topic: "BLOCKCHAIN",
    slug: "how-a-blockchain-works",
    title: "How a blockchain works",
    summary: "Blocks, confirmations, and why a confirmed transfer cannot be reversed.",
    body: `A blockchain is a list of records grouped into blocks. Each block contains a fingerprint of the block before it, so changing an old record would change every block after it, which the rest of the network would reject.

## Confirmations

When your transfer is included in a block, it has one confirmation. Each later block adds another. Services wait for several confirmations before treating a deposit as final.

## Public by design

Most blockchains are public. Anyone can see the amounts and addresses involved in every transfer, even if not the names behind them.`,
  },
  {
    section: "ACADEMY",
    topic: "RISK",
    slug: "understanding-risk",
    title: "Understanding the risks",
    summary: "Price swings, loss, scams and regulation: what can go wrong.",
    body: `Cryptocurrencies carry risks that ordinary savings do not.

- Prices can fall sharply, and may not recover.
- A transfer sent to the wrong address or network usually cannot be recovered.
- Scams are common. Be wary of anyone promising fixed or high returns, or pressing you to act quickly.
- Rules differ by country and can change, which can affect what services are available to you.
- Platforms can fail. Check what protections, if any, apply to yours.

Past performance does not predict future results. Decide how much you could afford to lose before you start, and do not borrow to buy.`,
  },
  {
    section: "ACADEMY",
    topic: "SECURITY",
    slug: "staying-safe",
    title: "Staying safe from scams",
    summary: "Common tricks, and the habits that defeat most of them.",
    body: `Most losses come from people being tricked, not from systems being broken.

## Common tricks

- Messages pretending to be support, asking for codes or a recovery phrase.
- Fake websites with an address one letter away from the real one.
- Offers that double your coins, or guarantee a return.
- Someone you met online who encourages you to invest through a site they recommend.

## Habits that help

- Turn on two-factor authentication everywhere it is offered.
- Type the address of a site yourself, or use a bookmark.
- Never share codes, passwords or recovery phrases.
- Take your time. Pressure to hurry is a warning sign.`,
  },
];
