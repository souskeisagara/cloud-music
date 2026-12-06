// Audio & MV stream resolution (with VIP quality locks, MediaKind switching),
// bilingual LRC lyrics with preview-offset alignment, and cloud playback scrobbling.

import {
  eapiClientLog,
  eapiRequest,
  isSongCloudOwned,
  isSongCopyrightBlocked,
  isSongUnavailable,
  mapSongItem,
  mediaHeaders,
  normalizeHTTPS,
  positiveID,
  replacementSongID,
  sessionCacheGet,
  sessionCacheGetJSON,
  sessionCacheSet,
  sessionCacheSetJSON,
  text,
} from "./api.js";
import { cachedSongPrivilege, fetchPlaylistTracks, fetchSongsByIDs, rememberPrivilege } from "./catalog.js";
import { t } from "./i18n.js";

const AUDIO_LEVELS = [
  { id: "hires", labelKey: "qualityHires", rank: 4 },
  { id: "lossless", labelKey: "qualityLossless", rank: 3 },
  { id: "exhigh", labelKey: "qualityExhigh", rank: 2 },
  { id: "standard", labelKey: "qualityStandard", rank: 1 },
];

const songMetaCache = new Map();
const mvDetailCache = new Map();

function saveSongSource(songID, sourceID, sourceType) {
  if (!songID || !sourceID) return;
  sessionCacheSetJSON(`src:${songID}`, { sourceID, sourceType: sourceType || "list" }, 3600);
}

function loadSongSource(songID) {
  if (!songID) return null;
  const hit = sessionCacheGetJSON(`src:${songID}`);
  return hit && hit.sourceID ? hit : null;
}

function hasRecentReport(kind, songID) {
  return sessionCacheGet(`rpt:${kind}:${songID}`) === "1";
}

function markRecentReport(kind, songID, ttlSec) {
  sessionCacheSet(`rpt:${kind}:${songID}`, "1", ttlSec);
}

function cleanupLegacyStorageKeys() {
  try {
    if (typeof host !== "undefined" && host.storage && typeof host.storage.delete === "function") {
      host.storage.delete("ncm_song_source");
      host.storage.delete("ncm_startplay_last");
    }
  } catch (_) {}
}

function cacheSet(map, key, value, limit) {
  if (map.size >= limit && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function levelRank(raw) {
  switch (text(raw).toLowerCase()) {
    case "vivid":
    case "jymaster":
    case "sky":
    case "jyeffect":
    case "hires":
      return 4;
    case "lossless":
      return 3;
    case "exhigh":
      return 2;
    case "higher":
    case "standard":
      return 1;
    default:
      return 0;
  }
}

function normalizeAudioLevel(raw) {
  const rank = levelRank(raw);
  if (rank === 4) return "hires";
  if (rank === 3) return "lossless";
  if (rank === 2) return "exhigh";
  if (rank === 1) return "standard";
  return "";
}

function autoLevelFor(priv) {
  const plRank = levelRank(priv?.plLevel);
  if (plRank >= 4) return "hires";
  if (plRank >= 3) return "lossless";
  return "exhigh";
}

function normalizeMatchTitle(raw) {
  return text(raw).toLowerCase().replace(/[\s\u3000]+/g, "");
}

async function getSongMeta(songID, authOpts = {}) {
  const cached = songMetaCache.get(songID) || sessionCacheGetJSON(`meta:${songID}`);
  if (cached && cached.priv && "replacementID" in cached) {
    cacheSet(songMetaCache, songID, cached, 256);
    return cached;
  }
  const songs = await fetchSongsByIDs([songID], authOpts).catch(() => []);
  const song = songs[0] || null;
  const priv = song?.privilege || cachedSongPrivilege(songID);
  if (song) {
    const mapped = mapSongItem(song, { privilege: priv });
    const rawArtists = Array.isArray(song?.ar)
      ? song.ar
      : Array.isArray(song?.artists)
        ? song.artists
        : [];
    const artistIDs = rawArtists.map((a) => positiveID(a?.id)).filter(Boolean);
    const artistName = rawArtists.map((a) => text(a?.name)).find(Boolean) || "";
    const meta = {
      title: text(song?.name),
      artistIDs,
      artistName,
      mvid: positiveID(song?.mv ?? song?.mvid),
      albumID: positiveID(song?.al?.id ?? song?.album?.id),
      dt: Number(song?.dt || 0),
      fee: Number(song?.fee ?? priv?.fee ?? 0),
      priv,
      hasCloud: isSongCloudOwned(song, priv),
      copyrightBlocked: isSongCopyrightBlocked(song, priv),
      replacementID: replacementSongID(song),
      mapped,
    };
    cacheSet(songMetaCache, songID, meta, 256);
    sessionCacheSetJSON(`meta:${songID}`, meta, 900);
    return meta;
  }
  return (
    cached || {
      title: "",
      artistIDs: [],
      artistName: "",
      mvid: "",
      albumID: "",
      dt: 0,
      fee: 0,
      priv,
      hasCloud: false,
      copyrightBlocked: false,
      replacementID: "",
      mapped: null,
    }
  );
}

async function fetchSongURL(songID, level, authOpts = {}) {
  const validLevel = AUDIO_LEVELS.some((q) => q.id === level) ? level : "exhigh";
  const encodeType = validLevel === "hires" || validLevel === "lossless" ? "flac" : "mp3";
  let urlRes = await eapiRequest(
    "/api/song/enhance/player/url/v1",
    {
      ids: `[${songID}]`,
      level: validLevel,
      encodeType,
    },
    authOpts
  );
  let entry = Array.isArray(urlRes?.data) ? urlRes.data[0] : null;
  let streamURL = normalizeHTTPS(entry?.url);
  if (!streamURL && validLevel !== "standard" && Number(entry?.code) !== 404) {
    const fallbackRes = await eapiRequest(
      "/api/song/enhance/player/url/v1",
      {
        ids: `[${songID}]`,
        level: "standard",
        encodeType: "mp3",
      },
      authOpts
    ).catch(() => null);
    const fbEntry = Array.isArray(fallbackRes?.data) ? fallbackRes.data[0] : null;
    if (normalizeHTTPS(fbEntry?.url)) {
      urlRes = fallbackRes;
      entry = fbEntry;
      streamURL = normalizeHTTPS(fbEntry.url);
    }
  }
  return { entry, streamURL, requestedLevel: validLevel };
}

async function findSameArtistFallbackID(songID, meta, authOpts = {}) {
  const wantTitle = normalizeMatchTitle(meta?.title);
  const artistIDs = Array.isArray(meta?.artistIDs) ? meta.artistIDs : [];
  if (!wantTitle || artistIDs.length === 0) return "";
  const cacheKey = `alt:${songID}`;
  const cached = sessionCacheGet(cacheKey);
  if (cached !== undefined) return positiveID(cached);

  const query = meta.artistName ? `${meta.title} ${meta.artistName}` : meta.title;
  const body = await eapiRequest(
    "/api/cloudsearch/pc",
    {
      s: query,
      type: 1,
      limit: 15,
      offset: 0,
      total: false,
    },
    authOpts
  ).catch(() => null);
  const songs = Array.isArray(body?.result?.songs) ? body.result.songs : [];
  let bestID = "";
  let bestScore = -1;
  for (let i = 0; i < songs.length; i++) {
    const cand = songs[i];
    const cid = positiveID(cand?.id);
    if (!cid || cid === songID) continue;
    const priv = cand?.privilege;
    if (!priv || Number(priv.st) < 0) continue;
    if (normalizeMatchTitle(cand?.name) !== wantTitle) continue;
    const candArtists = Array.isArray(cand?.ar) ? cand.ar : Array.isArray(cand?.artists) ? cand.artists : [];
    const candArtistSet = new Set(candArtists.map((a) => positiveID(a?.id)).filter(Boolean));
    if (!artistIDs.every((id) => candArtistSet.has(id))) continue;
    const fee = Number(cand?.fee ?? priv?.fee ?? 0);
    const pl = Number(priv?.pl || 0);
    const score = (fee === 4 ? 0 : fee === 1 ? 10 : 100) + (pl > 0 ? 50 : 0) + Math.min(pl / 100000, 20);
    if (score > bestScore) {
      bestScore = score;
      bestID = cid;
    }
  }
  sessionCacheSet(cacheKey, bestID, 600);
  return bestID;
}

function audioContentType(typeRaw, url) {
  const lower = text(typeRaw).toLowerCase();
  if (lower === "flac" || /\.flac(?:[?#]|$)/i.test(url)) return "audio/flac";
  if (lower === "m4a" || /\.m4a(?:[?#]|$)/i.test(url)) return "audio/mp4";
  if (lower === "aac" || /\.aac(?:[?#]|$)/i.test(url)) return "audio/aac";
  if (lower === "wav" || /\.wav(?:[?#]|$)/i.test(url)) return "audio/wav";
  return "audio/mpeg";
}

function buildAudioQualities(priv, actualLevel, signedIn) {
  const copy = t();
  const actualRank = levelRank(actualLevel);
  const declaredMaxRank = levelRank(priv?.playMaxBrLevel || priv?.maxBrLevel);
  const maxRank = declaredMaxRank > 0 ? Math.max(declaredMaxRank, actualRank) : Math.max(actualRank, 3);
  const playRank = Math.max(levelRank(priv?.plLevel), actualRank);

  const out = [];
  for (let i = 0; i < AUDIO_LEVELS.length; i++) {
    const q = AUDIO_LEVELS[i];
    if (q.rank > maxRank) {
      continue;
    }
    let limit;
    if (q.rank > playRank) {
      if (!signedIn && q.rank <= 2) {
        limit = "login";
      } else {
        limit = "membership";
      }
    }
    out.push({
      id: q.id,
      label: copy[q.labelKey] || q.id,
      limit,
    });
  }
  return { qualities: out, maxRank, playRank };
}

export async function reportPlayback({ data, secret } = {}) {
  const ref = data?.ref;
  const partID = text(data?.partID);
  const rawSeconds = Math.max(0, Math.round(Number(data?.seconds || 0)));
  const finished = Boolean(data?.finished);
  const songID = positiveID(partID) || (text(ref?.kind) === "video" ? positiveID(ref?.id) : "") || positiveID(data?.itemID);
  if (!songID) return {};

  cleanupLegacyStorageKeys();
  const authOpts = { csrf: text(secret?.csrf), musicU: text(secret?.musicU) };
  const meta = await getSongMeta(songID, authOpts).catch(() => null);
  const durationSec = meta?.dt > 0 ? Math.max(1, Math.round(meta.dt / 1000)) : 0;
  // When a track finishes naturally, the host resets seconds=0 with finished=true;
  // NetEase ignores playend logs with time=0, so always report the real track duration.
  const playedSec = finished ? durationSec || Math.max(rawSeconds, 180) : rawSeconds;

  let sourceID = "";
  if (text(ref?.kind) === "series") {
    const [prefix, sid] = text(ref?.id).split(":");
    if ((prefix === "pl" || prefix === "al") && positiveID(sid)) {
      sourceID = positiveID(sid);
    }
  }
  if (!sourceID) {
    const cachedSrc = loadSongSource(songID);
    if (cachedSrc?.sourceID) {
      sourceID = cachedSrc.sourceID;
    } else if (meta?.albumID) {
      sourceID = meta.albumID;
    }
  }

  const content = `id=${sourceID}`;

  // 1) Independent startplay request -> populates /api/play-record/song/list ("Recently Played")
  if (!hasRecentReport("startplay", songID)) {
    const startLogs = JSON.stringify([
      {
        action: "startplay",
        json: {
          id: Number(songID),
          type: "song",
          mainsite: "1",
          mainsiteWeb: "1",
          content,
        },
      },
    ]);
    await eapiClientLog("/api/feedback/weblog", { logs: startLogs }, secret).catch(() => null);
    markRecentReport("startplay", songID, 120);
  }

  // 2) Independent play/playend request -> increments listening count & rankings
  const shouldReportPlay =
    finished ||
    (durationSec > 0 && playedSec >= Math.round(durationSec * 0.8)) ||
    playedSec >= 30;
  if (shouldReportPlay && (!hasRecentReport("play", songID) || finished)) {
    const playLogs = JSON.stringify([
      {
        action: "play",
        json: {
          download: 0,
          end: "playend",
          id: Number(songID),
          sourceId: sourceID,
          time: playedSec,
          type: "song",
          wifi: 0,
          source: "list",
          mainsite: "1",
          mainsiteWeb: "1",
          content,
        },
      },
    ]);
    await eapiClientLog("/api/feedback/weblog", { logs: playLogs }, secret).catch(() => null);
    markRecentReport("play", songID, 120);
  }

  return {};
}

async function resolveSongTarget(ref, partID, authOpts = {}) {
  const copy = t();
  const kind = text(ref?.kind);
  const rawID = text(ref?.id);
  if (kind === "video") {
    const id = positiveID(rawID);
    if (!id) throw { code: "permission" };
    return { songID: id, partID: partID || "", episodes: undefined };
  }
  if (kind === "series") {
    const [prefix, id] = rawID.split(":");
    if (prefix === "pl" && positiveID(id)) {
      const { tracks } = await fetchPlaylistTracks(id, 300, authOpts);
      const episodes = tracks
        .map((s) => {
          const sid = positiveID(s?.id);
          if (!sid) return undefined;
          const ar = (s?.ar || []).map((a) => text(a?.name)).filter(Boolean).join(" / ");
          const priv = s?.privilege || cachedSongPrivilege(sid);
          const ep = {
            title: ar ? `${text(s.name)} · ${ar}` : text(s.name),
            partID: sid,
            ref: { kind: "video", id: sid },
            durationSeconds: s.dt > 0 ? Math.max(1, Math.round(s.dt / 1000)) : undefined,
          };
          if (isSongUnavailable(s, priv)) {
            ep.unavailable = true;
            ep.status = copy.noCopyright;
          }
          return ep;
        })
        .filter(Boolean);
      const chosen = positiveID(partID) || episodes.find((e) => !e.unavailable)?.partID || episodes[0]?.partID;
      if (!chosen) throw { code: "expired" };
      saveSongSource(chosen, id, "list");
      return { songID: chosen, partID: chosen, episodes };
    }
    if (prefix === "al" && positiveID(id)) {
      const body = await eapiRequest(`/api/v1/album/${id}`, {}, authOpts);
      const songs = Array.isArray(body?.songs) ? body.songs : [];
      const episodes = songs
        .map((s) => {
          const sid = positiveID(s?.id);
          if (!sid) return undefined;
          const priv = s?.privilege || cachedSongPrivilege(sid);
          if (s?.privilege && typeof s.privilege === "object") {
            rememberPrivilege(sid, s.privilege);
          }
          const ep = {
            title: text(s.name),
            partID: sid,
            ref: { kind: "video", id: sid },
            durationSeconds: s.dt > 0 ? Math.max(1, Math.round(s.dt / 1000)) : undefined,
          };
          if (isSongUnavailable(s, priv)) {
            ep.unavailable = true;
            ep.status = copy.noCopyright;
          }
          return ep;
        })
        .filter(Boolean);
      const chosen = positiveID(partID) || episodes.find((e) => !e.unavailable)?.partID || episodes[0]?.partID;
      if (!chosen) throw { code: "expired" };
      saveSongSource(chosen, id, "album");
      return { songID: chosen, partID: chosen, episodes };
    }
  }
  throw { code: "unsupported" };
}

async function resolveMVPlan(mvid, songID, partID, episodes, requestedQuality, authOpts = {}) {
  let cached = mvDetailCache.get(mvid) || sessionCacheGetJSON(`mv:${mvid}`);
  if (!cached) {
    const detailRes = await eapiRequest("/api/v1/mv/detail", { id: Number(mvid) }, authOpts).catch(() => null);
    const brs = Array.isArray(detailRes?.data?.brs) ? detailRes.data.brs : [];
    const availableRes = brs
      .map((b) => Number(b?.br))
      .filter((n) => n >= 240)
      .sort((a, b) => b - a);
    cached = {
      resList: availableRes.length > 0 ? availableRes : [1080, 720, 480],
      durationMs: Number(detailRes?.data?.duration || 0),
    };
    cacheSet(mvDetailCache, mvid, cached, 128);
    sessionCacheSetJSON(`mv:${mvid}`, cached, 1800);
  }
  const resList = cached.resList;
  const wanted = Number(requestedQuality) || resList[0] || 1080;
  const chosenRes = resList.includes(wanted) ? wanted : resList[0];

  const mvRes = await eapiRequest(
    "/api/song/enhance/play/mv/url",
    {
      id: Number(mvid),
      r: chosenRes,
    },
    authOpts
  );
  const rawURL = normalizeHTTPS(mvRes?.data?.url);
  if (!rawURL) {
    throw { code: "expired", message: "MV stream unavailable." };
  }
  const qualities = resList.map((r) => ({ id: String(r), label: `${r}P` }));
  const durationMs = cached.durationMs;
  return {
    itemID: songID,
    partID,
    duration: durationMs > 0 ? durationMs / 1000 : 0,
    quality: String(chosenRes),
    qualities,
    availableKinds: ["audio", "video"],
    access: "granted",
    episodes,
    streams: [
      {
        format: "direct",
        video: {
          contentType: "video/mp4",
          resource: { urls: [rawURL], headers: mediaHeaders() },
        },
      },
    ],
  };
}

export async function resolvePlayback({
  ref,
  partID = "",
  quality = "",
  mediaKind = "",
  signedIn = false,
  secret,
} = {}) {
  const copy = t();
  const authOpts = { csrf: text(secret?.csrf), musicU: text(secret?.musicU) };
  const target = await resolveSongTarget(ref, partID, authOpts);
  const songID = target.songID;
  const meta = await getSongMeta(songID, authOpts);
  const mvid = meta.mvid;
  const availableKinds = mvid ? ["audio", "video"] : ["audio"];

  if (mediaKind === "video" && mvid) {
    return resolveMVPlan(mvid, songID, target.partID, target.episodes, quality, authOpts);
  }

  const explicitQuality = AUDIO_LEVELS.some((q) => q.id === quality) ? quality : "";
  let playSongID = songID;
  let playMeta = meta;
  let entry = null;
  let streamURL = "";
  let validLevel = explicitQuality || autoLevelFor(meta.priv);

  if (meta.copyrightBlocked && !meta.hasCloud && meta.replacementID) {
    playSongID = meta.replacementID;
    playMeta = await getSongMeta(playSongID, authOpts);
    validLevel = explicitQuality || autoLevelFor(playMeta.priv);
    const repRes = await fetchSongURL(playSongID, validLevel, authOpts).catch(() => null);
    entry = repRes?.entry || null;
    streamURL = repRes?.streamURL || "";
    validLevel = repRes?.requestedLevel || validLevel;
  } else {
    const primaryRes = await fetchSongURL(songID, validLevel, authOpts);
    entry = primaryRes.entry;
    streamURL = primaryRes.streamURL;
    validLevel = primaryRes.requestedLevel;

    if (!streamURL && !meta.hasCloud && meta.replacementID && meta.replacementID !== songID) {
      const repMeta = await getSongMeta(meta.replacementID, authOpts);
      const repLevel = explicitQuality || autoLevelFor(repMeta.priv);
      const repRes = await fetchSongURL(meta.replacementID, repLevel, authOpts).catch(() => null);
      if (repRes?.streamURL) {
        playSongID = meta.replacementID;
        playMeta = repMeta;
        entry = repRes.entry;
        streamURL = repRes.streamURL;
        validLevel = repRes.requestedLevel;
      }
    }
  }

  if (
    !streamURL &&
    !meta.hasCloud &&
    (meta.copyrightBlocked || (Number(entry?.code) === 404 && Number(meta.fee || entry?.fee || 0) === 0))
  ) {
    const altID = await findSameArtistFallbackID(songID, meta, authOpts);
    if (altID && altID !== playSongID) {
      const altMeta = await getSongMeta(altID, authOpts);
      const altLevel = explicitQuality || autoLevelFor(altMeta.priv);
      const altRes = await fetchSongURL(altID, altLevel, authOpts).catch(() => null);
      if (altRes?.streamURL) {
        playSongID = altID;
        playMeta = altMeta;
        entry = altRes.entry;
        streamURL = altRes.streamURL;
        validLevel = altRes.requestedLevel;
      }
    }
  }

  const durationSec =
    Number(entry?.time || 0) > 0
      ? Number(entry.time) / 1000
      : playMeta.dt > 0
        ? playMeta.dt / 1000
        : meta.dt > 0
          ? meta.dt / 1000
          : 0;

  if (!streamURL) {
    const fee = Number(playMeta.fee || meta.fee || entry?.fee || 0);
    const restriction = fee === 4 ? "purchase" : fee === 1 ? "membership" : "source";
    return {
      itemID: songID,
      partID: target.partID,
      duration: durationSec,
      availableKinds,
      access: "restricted",
      restriction,
      episodes: target.episodes,
    };
  }

  const actualLevel = normalizeAudioLevel(entry?.level);
  const selectedQuality = actualLevel || (AUDIO_LEVELS.some((q) => q.id === validLevel) ? validLevel : "standard");
  const { qualities, maxRank } = buildAudioQualities(playMeta.priv, selectedQuality, signedIn);

  let restriction;
  if (explicitQuality) {
    const reqRank = levelRank(explicitQuality);
    const gotRank = levelRank(selectedQuality);
    const listed = qualities.find((q) => q.id === explicitQuality);
    if (listed?.limit) {
      restriction = listed.limit;
    } else if (reqRank > maxRank) {
      restriction = "source";
    } else if (gotRank > 0 && gotRank < reqRank) {
      restriction = signedIn || reqRank >= 3 ? "membership" : "login";
    }
  }

  const trialInfo = entry?.freeTrialInfo;
  const isTrial = Boolean(trialInfo);
  const trialStartMs = isTrial && Number(trialInfo?.start) > 0 ? Math.round(Number(trialInfo.start) * 1000) : 0;
  const lrcID =
    playSongID !== songID
      ? `lrc:${playSongID}:${trialStartMs}:${songID}`
      : trialStartMs > 0
        ? `lrc:${songID}:${trialStartMs}`
        : `lrc:${songID}`;
  const contentType = audioContentType(entry?.type, streamURL);
  return {
    itemID: songID,
    partID: target.partID,
    duration: durationSec,
    quality: selectedQuality,
    qualities,
    availableKinds: mvid ? ["audio", "video"] : undefined,
    access: isTrial ? "preview" : "granted",
    restriction,
    previewRestriction: isTrial ? "membership" : undefined,
    episodes: target.episodes,
    subtitles: [
      {
        id: lrcID,
        label: copy.bilingualLyricsLabel,
        language: "zh",
        default: true,
      },
    ],
    streams: [
      {
        format: "direct",
        audio: {
          contentType,
          resource: { urls: [streamURL], headers: mediaHeaders() },
        },
      },
    ],
  };
}

function parseLRCLines(raw) {
  const out = [];
  if (!raw || typeof raw !== "string") return out;
  const lines = raw.split(/\r?\n/);
  const tagRe = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    tagRe.lastIndex = 0;
    const times = [];
    let match;
    let lastEnd = 0;
    while ((match = tagRe.exec(line)) !== null) {
      const min = parseInt(match[1], 10);
      const sec = parseInt(match[2], 10);
      const fracStr = match[3] || "0";
      const frac = fracStr.length === 1 ? parseInt(fracStr, 10) / 10 : fracStr.length === 2 ? parseInt(fracStr, 10) / 100 : parseInt(fracStr, 10) / 1000;
      const start = min * 60 + sec + frac;
      if (Number.isFinite(start) && start >= 0) {
        times.push(start);
      }
      lastEnd = match.index + match[0].length;
    }
    const content = line.slice(lastEnd).trim();
    if (!content || times.length === 0) continue;
    for (let j = 0; j < times.length; j++) {
      out.push({ start: times[j], text: content });
    }
  }
  out.sort((a, b) => a.start - b.start);
  return out;
}

export async function readSubtitles({ ref, track, secret } = {}) {
  let songID = "";
  let fallbackSongID = "";
  let offsetSec = 0;
  const trackID = text(track?.id);
  if (trackID.startsWith("lrc:")) {
    const parts = trackID.split(":");
    songID = positiveID(parts[1]);
    if (parts[2]) {
      const ms = Number(parts[2]);
      if (Number.isFinite(ms) && ms > 0) offsetSec = ms / 1000;
    }
    if (parts[3]) {
      fallbackSongID = positiveID(parts[3]);
    }
  }
  if (!songID) {
    songID = positiveID(ref?.id);
  }
  if (!songID) return { cues: [] };

  const authOpts = { csrf: text(secret?.csrf), musicU: text(secret?.musicU) };
  let body = await eapiRequest(
    "/api/song/lyric",
    {
      id: Number(songID),
      lv: -1,
      tv: -1,
      rv: -1,
    },
    authOpts
  );
  let primary = parseLRCLines(body?.lrc?.lyric || "");
  if (primary.length === 0 && fallbackSongID && fallbackSongID !== songID) {
    const fbBody = await eapiRequest(
      "/api/song/lyric",
      {
        id: Number(fallbackSongID),
        lv: -1,
        tv: -1,
        rv: -1,
      },
      authOpts
    ).catch(() => null);
    const fbPrimary = parseLRCLines(fbBody?.lrc?.lyric || "");
    if (fbPrimary.length > 0) {
      body = fbBody;
      primary = fbPrimary;
    }
  }
  if (primary.length === 0) return { cues: [] };
  const trans = parseLRCLines(body?.tlyric?.lyric || "");

  const dedup = [];
  for (let i = 0; i < primary.length; i++) {
    const cur = primary[i];
    if (dedup.length > 0 && Math.abs(cur.start - dedup[dedup.length - 1].start) < 0.02) {
      if (!dedup[dedup.length - 1].text.includes(cur.text)) {
        dedup[dedup.length - 1].text += "\n" + cur.text;
      }
      continue;
    }
    dedup.push({ start: cur.start, text: cur.text, trans: "" });
  }

  const creditRe = /^(?:作词|作曲|编曲|制作人|演唱|词|曲|混音|母带|和声|吉他|贝斯|鼓|键盘|录音|监制|出品)\s*[:：]/;
  for (let j = 0; j < trans.length; j++) {
    const tr = trans[j];
    let bestIdx = -1;
    let bestScore = Infinity;
    for (let i = 0; i < dedup.length; i++) {
      if (dedup[i].trans) continue;
      const dist = Math.abs(dedup[i].start - tr.start);
      if (dist > 0.25) continue;
      const penalty = creditRe.test(dedup[i].text) ? 0.20 : 0;
      const score = dist + penalty;
      if (score < bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0 && tr.text !== dedup[bestIdx].text) {
      dedup[bestIdx].trans = tr.text;
    }
  }

  const cues = [];
  for (let i = 0; i < dedup.length; i++) {
    const rawStart = dedup[i].start - offsetSec;
    const rawNext = (i + 1 < dedup.length ? dedup[i + 1].start : dedup[i].start + 6) - offsetSec;
    if (offsetSec > 0 && rawNext <= 0) {
      continue;
    }
    const start = Math.max(0, rawStart);
    const end = rawNext > start + 0.05 ? rawNext : start + 2;
    const label = (dedup[i].trans ? `${dedup[i].text}\n${dedup[i].trans}` : dedup[i].text).trim();
    if (!label) continue;
    cues.push({ start, end, text: label });
  }
  return { cues };
}
