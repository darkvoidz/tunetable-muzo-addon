# Muzo Data addon for TuneTable

An unofficial addon. It isn't part of TuneTable, and Muzo Data is a third-party service that neither project runs or controls.

Plays songs in TuneTable from [Muzo Data](https://data.kouzu.in/docs): true lossless FLAC, with a 320 kbps AAC fallback.

It is a small Cloudflare Worker that speaks TuneTable's addon protocol (`/manifest.json`, `/search`, `/stream/{id}`) and answers from the Muzo Data API.

## Two ways to use it

- **Use the shared one.** Join the [TuneTable Discord](https://discord.gg/cfGtCUpfHn), open **#addons** and press **Get my addon link**. Paste your Muzo key and you get your personal addon link, visible only to you.
- **[Host it yourself](#host-it-yourself)** on your own free Cloudflare account, in about 5 minutes. Your key then only passes through a Worker you run.

## Your key stays out of the code

The Worker never stores your key. It goes in the addon URL you paste into TuneTable:

```
https://tunetable-muzo.<your-subdomain>.workers.dev/<your muzo_live_ key>/manifest.json
```

Someone who knows only the Worker's address can't spend your credits. Don't commit your key, and don't post the full addon URL anywhere public.

## Host it yourself

Free, about 5 minutes, no website or domain needed.

**In the browser:**

1. Sign up at [dash.cloudflare.com/sign-up](https://dash.cloudflare.com/sign-up). It's free and doesn't ask for a card.
2. Go to **Workers & Pages → Create → Create Worker**. Name it, for example `tunetable-muzo`, and click **Deploy**.
3. Click **Edit code**, replace everything with [`src/index.js`](src/index.js) and click **Deploy** again.
4. Leave **Protect with Cloudflare Access** off, or TuneTable can't reach it.

**Or from the command line:**

```bash
npm install
npx wrangler login
npm run deploy
```

Either way you get the Worker's address, for example `https://tunetable-muzo.yourname.workers.dev`. Opening it in a browser should say "Muzo Data addon for TuneTable". Cloudflare's free plan allows 100,000 requests a day, far more than one person needs.

To update it later, paste the new `src/index.js` into **Edit code** and click **Deploy**. The address stays the same.

## Add it in TuneTable

1. Get a key at [data.kouzu.in](https://data.kouzu.in/console). It starts with `muzo_live_`.
2. In TuneTable, open **Sources** and add an addon.
3. Paste `https://<worker address>/<your key>/manifest.json`.
4. Choose **Lossless (FLAC)** or **High (AAC 320 kbps)** in the addon's quality setting.

## Discord bot (optional)

The same Worker can run a Discord bot that hands out addon links. A `/muzo` command shows two buttons:

- **Get my addon link** opens a private form. Members paste their Muzo key, the bot checks it with Muzo (a free call), and replies with their personal addon link. Only they see the reply.
- **Host it myself** shows how to run this Worker on their own free Cloudflare account, for people who'd rather their key didn't pass through yours.

Every reply is ephemeral: only the person who clicked sees it. Keys aren't stored; with [user counting](#anonymous-user-counting-optional) on, only an anonymous fingerprint is.

To turn it on:

1. In the [Discord Developer Portal](https://discord.com/developers/applications), open your application and copy its **Public Key**.
2. In Cloudflare, open your Worker → **Settings → Variables and Secrets**, and add a variable named `DISCORD_PUBLIC_KEY` with that value.
3. Back in the Developer Portal, set **Interactions Endpoint URL** to `https://<your worker address>/discord` and save. Discord checks the address before it saves.
4. Register the `/muzo` command for your server:
   ```bash
   curl -X PUT "https://discord.com/api/v10/applications/<application id>/guilds/<server id>/commands" \
     -H "Authorization: Bot <bot token>" -H "Content-Type: application/json" \
     -d '[{"name":"muzo","description":"Set up the Muzo Data addon for TuneTable","type":1},
        {"name":"muzo-stats","description":"How many people use the Muzo addon","type":1,"default_member_permissions":"8"}]'
   ```

   `/muzo-stats` is for server admins only, and needs [user counting](#anonymous-user-counting-optional) turned on.

Without `DISCORD_PUBLIC_KEY`, the `/discord` path answers 503 and the addon works as before.

## Anonymous user counting (optional)

Shows how many different people use your Worker. Off unless you turn it on.

**What's stored:** for each key that searches or streams successfully, a fingerprint (a SHA-256 hash of the key, from which the key can't be recovered), the day it was first seen, and which days it was active. Daily records expire after 8 days. The bot also records which fingerprints got a link from it. No keys, IP addresses or song names are stored.

**What you see:**

- unique users, ever
- users active today and in the last 7 days
- how many got a link from the Discord bot

**To turn it on:**

1. In Cloudflare, go to **Storage & Databases → Workers KV → Create**, and name it `tunetable-muzo-users`.
2. Open your Worker → **Settings → Bindings → Add → KV namespace**. Set the variable name to `USERS` and pick that namespace.
3. In **Settings → Variables and Secrets**, add a **Secret** named `STATS_TOKEN`. Its value is a long password of your choosing.
4. Open `https://<your worker address>/stats?token=<your STATS_TOKEN>`. In Discord, server admins can also use `/muzo-stats`.

It stays within Workers KV's free plan: each person is written about once a day, and each copy of the Worker remembers who it has already seen.

## What it costs

Muzo's free tier gives 100 credits a day, reset at 00:00 UTC.

| Call | Credits |
| --- | --- |
| Search (`/ytm/search`) | 0.25 |
| Stream lookup (`/stream`) | 1 |
| The audio itself | free |

TuneTable caches searches and stream links for a few minutes, so replaying a track does not cost again. When a song is missing from Muzo's catalogue, or has no FLAC yet, the addon queues it through Muzo's free `/stream/add`, so a later play can find it.

## Errors you may see

| Message | Meaning |
| --- | --- |
| Muzo Data rejected the key | The key is wrong or was rolled. Paste the new one into the addon URL. |
| Today's credits are used up | The daily quota is spent. It resets at 00:00 UTC. |
| No audio for this track yet | Muzo doesn't have the song yet. It has been queued. |
