# Muzo Data addon for TuneTable

An unofficial addon. It isn't part of TuneTable, and Muzo Data is a third-party service that neither project runs or controls.

Plays songs in TuneTable from [Muzo Data](https://data.kouzu.in/docs): true lossless FLAC, with a 320 kbps AAC fallback.

It is a small Cloudflare Worker that speaks TuneTable's addon protocol (`/manifest.json`, `/search`, `/stream/{id}`) and answers from the Muzo Data API.

## Your key stays out of the code

The Worker stores no key. Your Muzo key goes in the addon URL you paste into TuneTable:

```
https://tunetable-muzo.<your-subdomain>.workers.dev/<your muzo_live_ key>/manifest.json
```

Someone who knows only the Worker's address can't spend your credits. Don't commit your key, and don't post the full addon URL anywhere public.

## Deploy (free Cloudflare account)

**In the browser:** in the Cloudflare dashboard, go to Workers & Pages → Create → Create Worker. Name it, click Deploy, then Edit code. Replace the code with [`src/index.js`](src/index.js) and click Deploy again. Leave "Protect with Cloudflare Access" off, or TuneTable can't reach it.

**From the command line:**

```bash
npm install
npx wrangler login
npm run deploy
```

Either way you get the Worker's address, for example `https://tunetable-muzo.yourname.workers.dev`.

## Add it in TuneTable

1. Get a key at [data.kouzu.in](https://data.kouzu.in/console). It starts with `muzo_live_`.
2. In TuneTable, open **Sources** and add an addon.
3. Paste `https://<worker address>/<your key>/manifest.json`.
4. Choose **Lossless (FLAC)** or **High (AAC 320 kbps)** in the addon's quality setting.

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
