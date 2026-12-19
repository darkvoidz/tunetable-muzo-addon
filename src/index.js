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
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (request.method !== "GET" && request.method !== "HEAD") {
      return error(405, "Only GET is supported");
    }

    const url = new URL(request.url);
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
        case "search":
          return await search(key, url.searchParams);
        case "stream":
          if (route.length !== 2) break;
          return await stream(key, route[1], url.searchParams, ctx);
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
