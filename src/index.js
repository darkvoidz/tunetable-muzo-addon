/**
 * Muzo Data addon for TuneTable.
 *
 * A Cloudflare Worker that speaks TuneTable's addon protocol
 * (`/manifest.json`, `/search?q=`, `/stream/{id}`) and answers it from the
 * Muzo Data API (https://data.kouzu.in).
 *
 * The Muzo key is never stored here. It travels as the first path segment of
 * the addon URL the listener pastes into TuneTable:
 *
 *     https://<worker>/<muzo_live_…>/manifest.json
 *
 * TuneTable keeps that URL in its own storage and hides the path in its logs.
 * Someone who knows only the Worker's address cannot spend the key's credits.
 *
 * Optional anonymous counting: with a KV namespace bound as USERS, the Worker
 * keeps a one-way fingerprint (a SHA-256 hash) of each key that searches or
 * streams successfully, so the owner can see how many people use it. Never the
 * key itself. Without USERS, nothing is stored at all.
 *
 * Credit cost per Muzo's docs: a search is 0.25 credit, a stream lookup is
 * 1 credit, and the audio itself is free. TuneTable caches both answers for
 * several minutes, so replaying a track does not cost again.
 */

const MUZO = "https://data.kouzu.in/api/v1";
const KEY_PATTERN = /^muzo_live_[0-9a-f]{48}$/i;
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const SEARCH_LIMIT = 10;
const ARTWORK_SIZE = 544;

const MANIFEST = {
  id: "muzo-data",
  name: "Muzo Data",
  version: "1.0.0",
  description: "True lossless FLAC, with a 320 kbps AAC fallback, from Muzo Data.",
  resources: ["search", "stream"],
  settings: [
    {
      key: "quality",
      type: "select",
      label: "Quality",
      default: "lossless",
      options: [
        { value: "lossless", label: "Lossless (FLAC)" },
        { value: "high", label: "High (AAC 320 kbps)" },
      ],
    },
  ],
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/discord") return discord(request, env, url, ctx);
    if (url.pathname === "/stats") return statsPage(request, env, url);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (request.method !== "GET" && request.method !== "HEAD") {
      return error(405, "Only GET is supported");
    }

    const segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const [key, ...route] = segments;

    if (!key) {
      return text(
        "Muzo Data addon for TuneTable.\n\n" +
          "Add it in TuneTable as https://" + url.host + "/<your muzo_live_ key>/manifest.json\n",
      );
    }
    if (!KEY_PATTERN.test(key)) {
      return error(401, "The addon URL must start with your Muzo key: /muzo_live_…/manifest.json");
    }

    try {
      switch (route[0]) {
        case undefined:
        case "manifest.json":
          return json(MANIFEST);
        case "search": {
          const res = await search(key, url.searchParams);
          // An empty query never reaches Muzo, so it proves nothing about the key.
          if ((url.searchParams.get("q") || "").trim()) ctx.waitUntil(countUser(env, key));
          return res;
        }
        case "stream": {
          if (route.length !== 2) break;
          const res = await stream(key, route[1], url.searchParams, ctx);
          if (res.ok) ctx.waitUntil(countUser(env, key));
          return res;
        }
      }
      return error(404, "No such endpoint");
    } catch (e) {
      if (e instanceof MuzoError) return error(e.status, e.message);
      return error(502, "Muzo Data could not be reached");
    }
  },
};

// ── Search ─────────────────────────────────────────────────────────────────

async function search(key, params) {
  const q = (params.get("q") || "").trim();
  if (!q) return json({ tracks: [] });

  const data = await muzo(key, "/ytm/search", { q, filter: "songs", limit: String(SEARCH_LIMIT) });
  const tracks = (data.items || [])
    .filter((item) => item && (item.type === "song" || !item.type))
    .map(toTrack)
    .filter((track) => track.id);
  return json({ tracks });
}

function toTrack(item) {
  const id = item.videoId || item.id || "";
  return {
    id: VIDEO_ID.test(id) ? id : "",
    title: item.title || "",
    artist: (item.artists || []).map((a) => a && a.name).filter(Boolean).join(", "),
    album: (item.album && item.album.name) || "",
    duration: typeof item.durationSeconds === "number" ? item.durationSeconds : null,
    artworkURL: largestArtwork(item.thumbnails),
  };
}

/** The biggest thumbnail, asked for at album-art size where Google's URL allows it. */
function largestArtwork(thumbnails) {
  if (!Array.isArray(thumbnails) || thumbnails.length === 0) return null;
  const best = thumbnails.reduce((a, b) => ((b.width || 0) > (a.width || 0) ? b : a));
  if (!best.url) return null;
  return best.url.replace(/=w\d+-h\d+/, `=w${ARTWORK_SIZE}-h${ARTWORK_SIZE}`);
}

// ── Stream ─────────────────────────────────────────────────────────────────

async function stream(key, id, params, ctx) {
  if (!VIDEO_ID.test(id)) return error(400, "Not a valid track id");
  const wantLossless = (params.get("quality") || "lossless").toLowerCase() !== "high";

  let data;
  try {
    data = await muzo(key, "/stream", { id });
  } catch (e) {
    // Not in Muzo's catalogue yet: ask for it (free, no key) so a later play works.
    if (e instanceof MuzoError && e.status === 404) ctx.waitUntil(queue(id));
    throw e;
  }

  const available = data.available || {};
  const flac = data.losslessUrl && available.lossless !== false;
  const m4a = data.m4aUrl && available.m4a !== false;

  if (flac && (wantLossless || !m4a)) {
    return json({
      url: data.losslessUrl,
      format: "flac",
      quality: "lossless",
      codec: "flac",
      container: "flac",
      mimeType: "audio/flac",
    });
  }
  if (m4a) {
    if (!flac) ctx.waitUntil(queue(id));
    return json({
      url: data.m4aUrl,
      format: "aac",
      quality: "high",
      codec: "aac",
      container: "mp4",
      mimeType: "audio/mp4",
      bitrate: 320,
    });
  }
  ctx.waitUntil(queue(id));
  return error(404, "Muzo Data has no audio for this track yet; it has been queued");
}

function queue(id) {
  return fetch(`${MUZO}/stream/add?id=${encodeURIComponent(id)}`).catch(() => {});
}

// ── Muzo transport ─────────────────────────────────────────────────────────

class MuzoError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function muzo(key, path, query) {
  const target = new URL(MUZO + path);
  for (const [k, v] of Object.entries(query)) target.searchParams.set(k, v);
  const res = await fetch(target, { headers: { "X-API-Key": key, Accept: "application/json" } });
  if (res.ok) return res.json();

  let message = "";
  try {
    message = (await res.json()).error || "";
  } catch (_) {}
  switch (res.status) {
    case 401:
      throw new MuzoError(401, "Muzo Data rejected the key. Check it, or roll a new one in the Muzo console");
    case 402:
      throw new MuzoError(402, message || "This needs a paid Muzo Data plan");
    case 404:
      throw new MuzoError(404, message || "Muzo Data has no audio for this track yet");
    case 429:
      throw new MuzoError(429, "Today's Muzo Data credits are used up; they reset at 00:00 UTC");
    default:
      throw new MuzoError(502, message || `Muzo Data answered ${res.status}`);
  }
}

// ── Discord bot ────────────────────────────────────────────────────────────
//
// Optional. Discord sends its interactions (the /muzo command, button clicks
// and the key form) to https://<worker>/discord. Every reply is ephemeral:
// only the person who clicked sees it, so a key pasted into the form never
// appears in a channel. Nothing is stored.
//
// Needs one variable on the Worker: DISCORD_PUBLIC_KEY, the bot's public key
// from the Discord Developer Portal. Without it, /discord answers 503 and the
// addon works as before.

const REPO_URL = "https://github.com/darkvoidz/tunetable-muzo-addon";
const EPHEMERAL = 64;
const BUTTON_LINK = "muzo:link";
const BUTTON_SELF_HOST = "muzo:selfhost";
const KEY_FORM = "muzo:keyform";
const KEY_FIELD = "key";

async function discord(request, env, url, ctx) {
  if (!env.DISCORD_PUBLIC_KEY) return error(503, "The Discord bot isn't set up on this Worker");
  if (request.method !== "POST") return error(405, "Discord sends POST");

  const body = await request.text();
  const valid = await verifyDiscord(
    env.DISCORD_PUBLIC_KEY,
    request.headers.get("X-Signature-Ed25519"),
    request.headers.get("X-Signature-Timestamp"),
    body,
  );
  if (!valid) return new Response("Bad request signature", { status: 401 });

  const interaction = JSON.parse(body);
  switch (interaction.type) {
    case 1: // PING, sent by Discord when the endpoint is saved
      return discordReply({ type: 1 });
    case 2: // a slash command
      if (interaction.data.name === "muzo-stats") return statsCommand(interaction, env);
      return discordMessage(intro(), [linkButton(), selfHostButton()]);
    case 3: // a button
      if (interaction.data.custom_id === BUTTON_LINK) return keyForm();
      if (interaction.data.custom_id === BUTTON_SELF_HOST) return discordMessage(selfHostGuide());
      break;
    case 5: // the key form
      if (interaction.data.custom_id === KEY_FORM) return addonLink(interaction, url, env, ctx);
      break;
  }
  return discordMessage("Sorry, I didn't understand that.");
}

function intro() {
  return (
    "**Muzo Data addon for TuneTable**\n" +
    "Lossless FLAC, or AAC 320 kbps when there's no FLAC.\n\n" +
    "1. Make a free account at <https://data.kouzu.in> and copy your key (it starts with `muzo_live_`).\n" +
    "2. Press **Get my addon link** and paste it. Only you will see the answer.\n\n" +
    "Prefer not to send your key through this server's Worker? Press **Host it myself**."
  );
}

async function addonLink(interaction, url, env, ctx) {
  const field = interaction.data.components
    .flatMap((row) => row.components || [])
    .find((c) => c.custom_id === KEY_FIELD);
  const key = ((field && field.value) || "").trim();

  if (!KEY_PATTERN.test(key)) {
    return discordMessage(
      "That doesn't look like a Muzo key. It starts with `muzo_live_` followed by 48 letters and numbers. " +
        "Copy it again from <https://data.kouzu.in/console>.",
    );
  }

  // Free, and the one Muzo call that checks a key. Given a short deadline,
  // because Discord waits only three seconds for an answer.
  let checked = "";
  try {
    const res = await fetch(`${MUZO}/user/usage`, {
      headers: { "X-API-Key": key },
      signal: AbortSignal.timeout(2000),
    });
    if (res.status === 401 || res.status === 403) {
      return discordMessage(
        "Muzo Data says that key isn't valid. If you rolled it, copy the new one from <https://data.kouzu.in/console>.",
      );
    }
    if (res.ok) {
      checked = "✅ Muzo Data accepted your key.\n\n";
      ctx.waitUntil(countBotLink(env, key));
    }
  } catch (_) {
    // Muzo slow or down: hand out the link anyway, unchecked.
  }

  return discordMessage(
    checked +
      "**Your addon link.** In TuneTable, go to **Sources → Add a source** and paste:\n" +
      "```\n" + `${url.origin}/${key}/manifest.json` + "\n```\n" +
      "Then set the addon's quality to **Lossless (FLAC)**.\n\n" +
      "⚠️ This link contains your key. Don't share it with anyone or post it anywhere. " +
      "If it leaks, roll the key on Muzo's site and press **Get my addon link** again.",
  );
}

function selfHostGuide() {
  return (
    "**Host the addon on your own Cloudflare account** (free, about 5 minutes)\n" +
    "Your key then only passes through a Worker you run.\n" +
    "Full guide: <" + REPO_URL + "#host-it-yourself>\n\n" +
    "1. Sign up at <https://dash.cloudflare.com/sign-up>. It's free, and you don't need a website or domain.\n" +
    "2. Go to **Workers & Pages → Create → Create Worker**, name it (for example `tunetable-muzo`) and click **Deploy**.\n" +
    "3. Click **Edit code**, replace everything with the code from <" + REPO_URL + "/blob/main/src/index.js> and click **Deploy** again.\n" +
    "4. Leave **Protect with Cloudflare Access** off, or TuneTable can't reach it.\n" +
    "5. In TuneTable, add the addon as:\n" +
    "```\nhttps://<your worker address>/<your muzo_live_ key>/manifest.json\n```\n" +
    "Cloudflare's free plan allows 100,000 requests a day, far more than one person needs."
  );
}

function keyForm() {
  return discordReply({
    type: 9, // MODAL
    data: {
      custom_id: KEY_FORM,
      title: "Get my addon link",
      components: [
        {
          type: 1,
          components: [
            {
              type: 4, // text input
              custom_id: KEY_FIELD,
              label: "Your Muzo Data key",
              style: 1,
              min_length: 58,
              max_length: 58,
              required: true,
              placeholder: "muzo_live_…",
            },
          ],
        },
      ],
    },
  });
}

function linkButton() {
  return { type: 2, style: 1, label: "Get my addon link", custom_id: BUTTON_LINK };
}

function selfHostButton() {
  return { type: 2, style: 2, label: "Host it myself", custom_id: BUTTON_SELF_HOST };
}

function discordMessage(content, buttons) {
  const data = { content, flags: EPHEMERAL, allowed_mentions: { parse: [] } };
  if (buttons) data.components = [{ type: 1, components: buttons }];
  return discordReply({ type: 4, data });
}

function discordReply(body) {
  return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
}

async function verifyDiscord(publicKeyHex, signatureHex, timestamp, body) {
  if (!signatureHex || !timestamp) return false;
  try {
    const key = await crypto.subtle.importKey("raw", hexBytes(publicKeyHex), { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify(
      { name: "Ed25519" },
      key,
      hexBytes(signatureHex),
      new TextEncoder().encode(timestamp + body),
    );
  } catch (_) {
    return false;
  }
}

function hexBytes(hex) {
  const clean = hex.trim();
  if (!/^(?:[0-9a-f]{2})+$/i.test(clean)) throw new Error("not hex");
  return new Uint8Array(clean.match(/../g).map((b) => parseInt(b, 16)));
}

// ── Anonymous user counting ────────────────────────────────────────────────
//
// Optional: on only when a KV namespace is bound to this Worker as USERS.
// Stored, per key that has searched or streamed successfully:
//   u:<fingerprint>              the day it was first seen (kept)
//   d:<day>:<fingerprint>        it was active that day (expires after 8 days)
//   b:<fingerprint>              it got a link from the Discord bot (kept)
// A fingerprint is a SHA-256 hash of the key: the key can't be recovered from it.

const DAY_TTL_SECONDS = 8 * 24 * 60 * 60;
const ADMINISTRATOR = 8n;

/** Fingerprints already recorded today by this copy of the Worker, to spare KV a read per request. */
const seenToday = new Set();
let seenDay = "";

async function fingerprint(key) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("tunetable-muzo/v1:" + key));
  return [...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function today(offsetDays = 0) {
  return new Date(Date.now() - offsetDays * 86_400_000).toISOString().slice(0, 10);
}

async function countUser(env, key) {
  if (!env.USERS) return;
  try {
    const day = today();
    if (day !== seenDay) {
      seenDay = day;
      seenToday.clear();
    }
    const fp = await fingerprint(key);
    if (seenToday.has(fp)) return;
    seenToday.add(fp);

    const dayKey = `d:${day}:${fp}`;
    if (await env.USERS.get(dayKey)) return;
    await env.USERS.put(dayKey, "1", { expirationTtl: DAY_TTL_SECONDS });
    if (!(await env.USERS.get(`u:${fp}`))) await env.USERS.put(`u:${fp}`, day);
  } catch (_) {
    // Counting must never break playback.
  }
}

async function countBotLink(env, key) {
  if (!env.USERS) return;
  try {
    const fp = await fingerprint(key);
    if (!(await env.USERS.get(`b:${fp}`))) await env.USERS.put(`b:${fp}`, today());
  } catch (_) {}
}

async function listNames(env, prefix) {
  const names = [];
  let cursor;
  do {
    const page = await env.USERS.list({ prefix, cursor });
    for (const k of page.keys) names.push(k.name);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return names;
}

async function collectStats(env) {
  const [users, todayNames, botLinks] = await Promise.all([
    listNames(env, "u:"),
    listNames(env, `d:${today()}:`),
    listNames(env, "b:"),
  ]);
  const week = new Set();
  const days = await Promise.all([...Array(7).keys()].map((i) => listNames(env, `d:${today(i)}:`)));
  for (const names of days) for (const name of names) week.add(name.slice(name.lastIndexOf(":") + 1));
  return { totalUsers: users.length, activeToday: todayNames.length, active7Days: week.size, botLinks: botLinks.length };
}

function statsText(s) {
  return (
    `Unique users, ever: ${s.totalUsers}\n` +
    `Active today (UTC): ${s.activeToday}\n` +
    `Active in the last 7 days: ${s.active7Days}\n` +
    `Got a link from the Discord bot: ${s.botLinks}`
  );
}

async function statsPage(request, env, url) {
  if (!env.USERS || !env.STATS_TOKEN) return error(503, "User counting isn't set up on this Worker");
  const given = url.searchParams.get("token") || "";
  if (!(await sameSecret(given, env.STATS_TOKEN))) return error(401, "Wrong or missing token");
  return text(statsText(await collectStats(env)) + "\n");
}

async function statsCommand(interaction, env) {
  const permissions = BigInt((interaction.member && interaction.member.permissions) || 0);
  if ((permissions & ADMINISTRATOR) === 0n) return discordMessage("Only server admins can see the stats.");
  if (!env.USERS) return discordMessage("User counting isn't set up on this Worker.");
  try {
    return discordMessage("**Muzo addon users**\n" + statsText(await collectStats(env)));
  } catch (_) {
    return discordMessage("Couldn't read the stats just now. Try again in a minute.");
  }
}

/** Compares two secrets by their hashes, so the time taken says nothing about where they differ. */
async function sameSecret(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([a, b].map((v) => crypto.subtle.digest("SHA-256", enc.encode(v))));
  const p = new Uint8Array(x), q = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < p.length; i++) diff |= p[i] ^ q[i];
  return diff === 0;
}

// ── Responses ──────────────────────────────────────────────────────────────

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...CORS },
  });
}

function error(status, message) {
  return json({ error: message }, status);
}

function text(body) {
  return new Response(body, { headers: { "Content-Type": "text/plain; charset=utf-8", ...CORS } });
}
