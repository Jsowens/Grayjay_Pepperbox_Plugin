// Pepperbox TV source plugin for Grayjay.
//
// Authentication model
// --------------------
// Every Pepperbox resource is behind a paid subscription, so this plugin never
// calls a Pepperbox API unless the user is signed in.
//
// The plugin does not handle credentials. Signing in happens in Grayjay's login
// webview, which shows the official https://www.pepperbox.tv/login page. The user
// types their email and password there, and the site's own reCAPTCHA and sign-in
// flow run as they do in a normal browser. When the signed-in web app calls
// https://content.pepperbox.tv/v5/userchannels/ (the "completionUrl" in
// PepperboxConfig.json), Grayjay captures the "Authorization: bearer <token>"
// header the site sends to *.pepperbox.tv and closes the webview.
//
// After that, Grayjay adds that header to every request this script makes with
// the authenticated client (http.GET(url, headers, true)). The script never
// sees, stores or logs the token.
//
// The captured token expires on the site's schedule. When the API answers 401,
// the script throws LoginRequiredException so Grayjay asks the user to sign in
// again.

const PLATFORM = "Pepperbox";

const URL_WEB = "https://www.pepperbox.tv";

// API hosts used by the Pepperbox web app (environment "Production").
const HOST_USER = "https://user.pepperbox.tv";
const HOST_CONTENT = "https://content.pepperbox.tv";

const URL_USER_INFO = `${HOST_USER}/v1/userinfo/query?select=userid,display-name,email,subscription,subscription-status`;

const USER_AGENT = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.200 Mobile Safari/537.36";

const DEFAULT_HEADERS = {
    "User-Agent": USER_AGENT,
    "Accept": "application/json, text/plain, */*",
    "Origin": URL_WEB,
    "Referer": `${URL_WEB}/`,
    // The web app sends this on every API call.
    "x-platform": "web"
};

let config = {};
let settings = {};

// Persisted between app restarts via saveState(). Holds no credentials.
let state = {
    user: null, // { userId, displayName, hasSubscription } once the session is checked
    toastAt: 0 // ms timestamp of the last "Signed in" toast
};

// Grayjay runs several plugin instances at once (main, pagers, channels, trackers),
// each with its own state, so the sign-in toast is only shown from a user-facing
// action (opening a video) and at most this often.
const TOAST_INTERVAL_MS = 10 * 60 * 1000;

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

/** Restores the persisted state; unreadable state is ignored. */
function loadSavedState(savedState) {
    if (!savedState)
        return;
    try {
        const parsed = JSON.parse(savedState);
        if (parsed && typeof parsed === "object")
            state = Object.assign(state, parsed);
    } catch {
        log("Pepperbox: ignoring unreadable saved state");
    }
}

source.enable = function (conf, setts, savedState) {
    config = conf ?? {};
    settings = setts ?? {};
    loadSavedState(savedState);

    // Re-check the session with Pepperbox once per app start, so an expired or
    // invalid login is caught (and a valid one confirmed) early.
    state.user = null;
};

source.disable = function () { };

source.saveState = function () {
    return JSON.stringify(state);
};

// ---------------------------------------------------------------------------
// Authentication helpers
// ---------------------------------------------------------------------------

/**
 * Throws LoginRequiredException unless the user signed in through Grayjay's
 * login webview. Call this before any request to Pepperbox.
 */
function requireLogin() {
    if (!bridge.isLoggedIn())
        throw new LoginRequiredException("Sign in to your Pepperbox account to watch Pepperbox content.");
}

function sendRequest(method, url, body) {
    const headers = Object.assign({}, DEFAULT_HEADERS);
    if (method !== "POST")
        return http.GET(url, headers, true);
    headers["Content-Type"] = "application/json";
    return http.POST(url, JSON.stringify(body ?? {}), headers, true);
}

function checkResponse(resp, url) {
    if ([401, 403].includes(resp.code)) {
        state.user = null;
        throw new LoginRequiredException("Your Pepperbox session has expired. Sign in again to continue.");
    }
    if (!resp.isOk)
        throw new ScriptException(`Pepperbox request failed (${resp.code}): ${url}`);
}

function parseResponseBody(body, url) {
    if (!body)
        return null;
    try {
        return JSON.parse(body);
    } catch {
        throw new ScriptException(`Pepperbox returned an unreadable response: ${url}`);
    }
}

/**
 * Makes an authenticated request to a Pepperbox API and returns the parsed JSON.
 * Grayjay adds the captured Authorization header; this function never handles it.
 * @param {string} method "GET" or "POST"
 * @param {string} url
 * @param {Object} [body] JSON body for POST
 * @returns {any}
 */
function apiRequest(method, url, body) {
    requireLogin();
    const resp = sendRequest(method, url, body);
    checkResponse(resp, url);
    return parseResponseBody(resp.body, url);
}

function apiGet(url) {
    return apiRequest("GET", url);
}

/** The session summary kept in state.user, from the userinfo response (field names vary). */
function readUserInfo(info) {
    return {
        userId: firstDefined(info.userId, info.userid),
        displayName: firstDefined(info.displayName, info["display-name"]),
        hasSubscription: typeof info.hasSubscription === "boolean" ? info.hasSubscription : null
    };
}

function signInMessageFor(user, info) {
    const who = firstDefined(user.displayName, info.email);
    const message = `Signed in to Pepperbox${who ? " as " + who : ""}`;
    return user.hasSubscription === false ? message + " (no active subscription)" : message;
}

/**
 * Confirms the captured session works and returns the signed-in user's profile.
 * The result is cached for this app session; pass force=true to re-check.
 * @returns {{userId: string|null, displayName: string|null, hasSubscription: boolean|null}}
 */
function getCurrentUser(force) {
    requireLogin();
    if (state.user && !force)
        return state.user;

    const info = apiGet(URL_USER_INFO) ?? {};
    state.user = readUserInfo(info);
    state.signInMessage = signInMessageFor(state.user, info);
    log("Pepperbox: " + state.signInMessage);
    return state.user;
}

/** True when the sign-in toast was shown less than TOAST_INTERVAL_MS ago. */
function toastShownRecently(now) {
    return Boolean(state.toastAt) && now - state.toastAt < TOAST_INTERVAL_MS && now >= state.toastAt;
}

/**
 * Shows the "Signed in to Pepperbox as ..." toast, at most once per
 * TOAST_INTERVAL_MS. Only call this from a user-facing action.
 */
function announceSignIn() {
    const now = Date.now();
    if (!state.signInMessage || toastShownRecently(now))
        return;
    state.toastAt = now;
    bridge.toast(state.signInMessage);
}

/**
 * Throws if the signed-in account has no active subscription, so Grayjay shows
 * a clear message instead of failing requests for paid content.
 */
function requireSubscription() {
    const user = getCurrentUser(false);
    if (user.hasSubscription === false)
        throw new ScriptException("Your Pepperbox account has no active subscription. Subscribe at pepperbox.tv to watch in Grayjay.");
}

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

function isNil(value) {
    return value === undefined || value === null;
}

/** The first argument that is neither undefined nor null, or null when there is none. */
function firstDefined(...values) {
    return values.find(v => !isNil(v)) ?? null;
}

function arrayOrEmpty(value) {
    return Array.isArray(value) ? value : [];
}

/** obj[key] as an array, or [] when obj is missing or the value is not an array. */
function fieldList(obj, key) {
    return arrayOrEmpty(obj ? obj[key] : undefined);
}

/** The "media" list of an API response, or []. */
function mediaOf(result) {
    return fieldList(result, "media");
}

/** (obj && obj[key]) ?? fallback */
function fieldOr(obj, key, fallback) {
    return (obj && obj[key]) ?? fallback;
}

/** A PlatformID for this plugin. */
function platformId(value) {
    return new PlatformID(PLATFORM, String(value), config.id);
}

function isLoginError(e) {
    return Boolean(e) && e.plugin_type === "ScriptLoginRequiredException";
}

/** For best-effort requests: ignore any failure except a lost session. */
function rethrowLoginLoss(e) {
    if (isLoginError(e))
        throw e;
}

/** requireLogin() and an active subscription: the start of every source method that reads content. */
function requireSession() {
    requireLogin();
    requireSubscription();
}

// ---------------------------------------------------------------------------
// Converters
//
// Pure functions that turn Pepperbox "Media" items into Grayjay models. Every
// list endpoint (recommendations, search, creator tabs, follows, editorial
// pages) returns the same Media shape, so one converter serves all feeds.
// ---------------------------------------------------------------------------

/** Clock parts of "H:MM:SS", "MM:SS" or "SS", or null when it is not one. */
function clockParts(str) {
    const text = typeof str === "string" ? str.trim() : "";
    const parts = text.split(":");
    return text && parts.length <= 3 && parts.every(p => /^\d+$/.test(p)) ? parts : null;
}

/** "H:MM:SS", "MM:SS" or "SS" to seconds. Anything unreadable gives 0. */
function parseDuration(str) {
    const parts = clockParts(str);
    return parts ? parts.reduce((seconds, part) => seconds * 60 + parseInt(part, 10), 0) : 0;
}

/**
 * Returns n as a finite integer, or fallback. Grayjay Desktop maps numeric plugin
 * fields to C# long/int and logs "FAILED TO PARSE VALUE ON Int64 (Value: NaN)" for
 * anything that is not a finite number, so every number handed to a model goes
 * through this.
 */
function toInt(n, fallback) {
    return (typeof n === "number" && isFinite(n)) ? Math.trunc(n) : fallback;
}

// Days, hours, minutes and seconds (each optional, possibly fractional), in capture-group order.
const RE_ISO_DURATION = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/;
const ISO_UNIT_SECONDS = [86400, 3600, 60, 1];

/** ISO-8601 duration ("PT28M28.166S", "PT1065.43335S", "P0DT1H2M3S") to whole seconds. Invalid gives 0. */
function parseIsoDuration(str) {
    const m = typeof str === "string" ? RE_ISO_DURATION.exec(str.trim()) : null;
    if (!m)
        return 0;
    const seconds = ISO_UNIT_SECONDS.reduce((sum, unit, i) => sum + parseFloat(m[i + 1] ?? 0) * unit, 0);
    return toInt(Math.round(seconds), 0);
}

/** ISO-8601 timestamp (with offset) to epoch seconds. Invalid gives 0. */
function parseDate(iso) {
    if (!iso)
        return 0;
    const ms = Date.parse(iso);
    // Pepperbox uses 0001-01-01 for "no date" (shows, seasons).
    if (isNaN(ms) || ms < 0)
        return 0;
    return Math.floor(ms / 1000);
}

// Image types to use as video thumbnails, best first, with approximate quality.
const THUMBNAIL_PREFERENCE = [
    { type: "thumbnail", quality: 360 },
    { type: "hero-web", quality: 720 },
    { type: "packshot", quality: 1080 },
    { type: "hero-mobile", quality: 480 }
];

const CREATOR_BADGE_TYPES = ["creator-badge", "channel-badge"];

/** The first image in the list whose type is one of types and that has a url. */
function findImageOfTypes(images, types) {
    return arrayOrEmpty(images).find(i => i && types.includes(i.type) && i.url);
}

/** URL of the first image of the first type (in the order given) that has one, or undefined. */
function findImage(images, types) {
    return types.map(type => findImageOfTypes(images, [type])).filter(Boolean).map(i => i.url)[0];
}

function pickThumbnails(images) {
    const sources = THUMBNAIL_PREFERENCE
        .map(pref => ({ url: findImage(images, [pref.type]), quality: pref.quality }))
        .filter(s => s.url)
        .map(s => new Thumbnail(s.url, s.quality));
    return new Thumbnails(sources);
}

function videoUrl(mediaId) {
    return `${URL_WEB}/video/${mediaId}`;
}

/** Creator page URL: the vanity slug when there is one, else the numeric id. */
function creatorPageUrl(slug, id) {
    return slug ? `${URL_WEB}/${slug}` : `${URL_WEB}/creators/${id}`;
}

function creatorUrl(media) {
    return creatorPageUrl(media.creatorTeamSlug, media.creatorTeamId);
}

function toAuthorLink(media) {
    const badge = findImageOfTypes(media.images, CREATOR_BADGE_TYPES);
    return new PlatformAuthorLink(
        platformId(media.creatorTeamId),
        media.creator ?? "",
        creatorUrl(media),
        badge ? badge.url : ""
    );
}

// Grayjay's counters for "unknown".
const NO_PLAYBACK_STATE = { viewCount: -1, playbackTime: -1 };

function pageUrls(url) {
    return { url: url, shareUrl: url };
}

/** Media to PlatformVideo, or null for items that are not videos (shows, seasons). */
function toPlatformVideo(media) {
    if (!media || isNil(media.mediaId))
        return null;
    return new PlatformVideo(Object.assign({
        id: platformId(media.mediaId),
        name: media.title ?? "",
        thumbnails: pickThumbnails(media.images),
        author: toAuthorLink(media),
        datetime: toInt(parseDate(media.datePublished), 0),
        duration: toInt(parseDuration(media.duration), 0),
        isLive: media.isLiveItem === true
    }, NO_PLAYBACK_STATE, pageUrls(videoUrl(media.mediaId))));
}

/** Converts a list of Media to PlatformVideos, dropping non-video items. */
function toPlatformVideos(mediaList) {
    return (mediaList ?? []).map(toPlatformVideo).filter(v => v !== null);
}

// Applied in order: drop the document preamble, turn <br> into newlines, strip tags, decode entities.
const HTML_TO_TEXT_STEPS = [
    [/<head[\s\S]*?<\/head>/gi, ""],
    [/<style[\s\S]*?<\/style>/gi, ""],
    [/<br\s*\/?>/gi, "\n"],
    [/<[^>]*>/g, ""],
    [/&nbsp;/g, " "],
    [/&lt;/g, "<"],
    [/&gt;/g, ">"],
    [/&quot;/g, "\""],
    [/&#39;/g, "'"],
    [/&amp;/g, "&"]
];

/** Pepperbox descriptions are HTML documents with a <head> and <style> preamble. */
function htmlToText(html) {
    if (!html)
        return "";
    return HTML_TO_TEXT_STEPS
        .reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), String(html))
        .trim();
}

/**
 * Drops entries (id.value) already in seen, and remembers the new ones. Falsy
 * entries are dropped too.
 */
function takeUnseen(list, seen) {
    return list.filter(entry => {
        const key = entry ? entry.id.value : null;
        const isNew = key !== null && !seen.has(key);
        if (isNew)
            seen.add(key);
        return isNew;
    });
}

/** Fetches one page of Media and converts it: {media, videos}, with videos already seen removed. */
function loadVideoPage(fetchPage, page, seen) {
    const media = fetchPage(page) ?? [];
    const videos = toPlatformVideos(media);
    return { media: media, videos: seen ? takeUnseen(videos, seen) : videos };
}

function videoPageHasMore(page, pageSize, opts) {
    if (opts.seen && page.videos.length === 0)
        return false;
    return opts.anyNonEmpty ? page.media.length > 0 : page.media.length >= pageSize;
}

/**
 * Generic video pager. fetchPage(page) returns an array of Media for that
 * 1-based page. By default a full page (pageSize items) means there may be
 * another. With opts.anyNonEmpty, any non-empty page means there may be another
 * (Pepperbox page sizes are not reliable). With opts.seen (a Set), videos
 * already returned on earlier pages are dropped and a page with nothing new
 * ends the paging, which guards against endpoints that ignore the page number.
 */
class PepperboxVideoPager extends VideoPager {
    constructor(fetchPage, page = 1, pageSize = 20, opts = {}) {
        const loaded = loadVideoPage(fetchPage, page, opts.seen);
        super(loaded.videos, videoPageHasMore(loaded, pageSize, opts), {});
        this.fetchPage = fetchPage;
        this.page = page;
        this.pageSize = pageSize;
        this.opts = opts;
    }

    nextPage() {
        return new PepperboxVideoPager(this.fetchPage, this.page + 1, this.pageSize, this.opts);
    }
}

/** A pager over fetchPage(page) -> Media[] that stops on an empty page or one with nothing new. */
function newVideoPager(fetchPage) {
    return new PepperboxVideoPager(fetchPage, 1, PAGE_SIZE, { anyNonEmpty: true, seen: new Set() });
}

// ---------------------------------------------------------------------------
// Source methods
//
// Every method calls requireLogin() (directly or through apiGet) before any
// request, so no Pepperbox resource is requested without the user's login.
// ---------------------------------------------------------------------------

const HOST_CONTENT_CACHE = "https://content-cache.pepperbox.tv";
const PAGE_SIZE = 20;

function qs(value) {
    return encodeURIComponent(String(value));
}

// ----- Home ----------------------------------------------------------------

// Values of the "Home feed" setting (PepperboxConfig.json), in dropdown order.
const HOME_FEEDS = ["Recommended", "Popular", "Following", "Latest"];

/** The HOME_FEEDS entry for a dropdown index ("2") or label ("popular", any case), or undefined. */
function homeFeedFromText(text) {
    if (/^\d+$/.test(text))
        return HOME_FEEDS[parseInt(text, 10)];
    return HOME_FEEDS.find(f => f.toLowerCase() === text.toLowerCase());
}

/** Maps the dropdown value (index string, number or label) to a HOME_FEEDS name. Unknown gives "Recommended". */
function homeFeedSetting() {
    const raw = (settings ?? {}).homeFeed;
    if (isNil(raw))
        return HOME_FEEDS[0];
    return homeFeedFromText(String(raw).trim()) ?? HOME_FEEDS[0];
}

/** Media of every row of a content-cache "pages/v1/..." response, flattened. */
function pageRowsMedia(page) {
    return fieldList(page, "pageRows").flatMap(row => fieldList(row, "media"));
}

/**
 * One live item as video Media, flagged live, or null when it has no numeric id.
 * UNTESTED: the live page was only ever recorded empty, so the item shape is a
 * guess: `mediaId` (or `id`) is the video id.
 */
function toLiveMedia(item) {
    const id = item ? firstDefined(item.mediaId, item.id) : undefined;
    if (typeof id !== "number" || !isFinite(id))
        return null;
    return Object.assign({}, item, { mediaId: id, isLiveItem: true });
}

/**
 * Live streams for the top of the home feed. UNTESTED: the live page was only ever
 * recorded empty ({pageRows:[{type:"livestreams", media:[]}]}), so the item shape is
 * a guess: items are read like normal Media, with `mediaId` (or `id`) as the video
 * id, and played through the normal /video/{mediaId} path. Items without a numeric
 * id are skipped. Any failure other than a lost session is ignored.
 */
function fetchLiveMedia() {
    try {
        const page = apiGet(`${HOST_CONTENT_CACHE}/pages/v1/live?pageRowSize=${PAGE_SIZE}`);
        return fieldList(page, "pageRows")
            .filter(row => row && row.type === "livestreams")
            .flatMap(row => fieldList(row, "media"))
            .map(toLiveMedia)
            .filter(item => item !== null);
    } catch (e) {
        rethrowLoginLoss(e);
        return [];
    }
}

function recommendations(name, page) {
    return mediaOf(apiGet(`${HOST_CONTENT}/v11/recommendations/${name}?page=${page}&count=${PAGE_SIZE}`));
}

function followsLatest(page) {
    return arrayOrEmpty(apiGet(`${HOST_CONTENT}/v5/userchannels/follows-latest?page=${page}&pageSize=${PAGE_SIZE}`));
}

/** The page endpoint has no paging parameter in any recording: one page only. */
function latestFeed(page) {
    if (page > 1)
        return [];
    return pageRowsMedia(apiGet(`${HOST_CONTENT_CACHE}/pages/v1/latest?pageRowSize=${PAGE_SIZE}`));
}

/** Recommendations; a brand-new account has none yet, so it shows what is popular instead. */
function recommendedFeed() {
    let feed = "recommended-for-you";
    return (page) => {
        const media = recommendations(feed, page);
        if (page !== 1 || media.length > 0 || feed !== "recommended-for-you")
            return media;
        feed = "popular";
        return recommendations(feed, 1);
    };
}

// Feed fetchers by HOME_FEEDS name. Each entry returns a function page -> Media[].
const HOME_FEED_SOURCES = {
    Recommended: recommendedFeed,
    Popular: () => (page) => recommendations("popular", page),
    Following: () => followsLatest,
    Latest: () => latestFeed
};

/** Live streams go first on the first page only. */
function withLiveMedia(page, media) {
    return page === 1 ? fetchLiveMedia().concat(media) : media;
}

source.getHome = function () {
    requireSession();
    const fetchFeed = (HOME_FEED_SOURCES[homeFeedSetting()] ?? recommendedFeed)();
    return newVideoPager((page) => withLiveMedia(page, fetchFeed(page)));
};

// ----- Subscriptions import ---------------------------------------------------

/**
 * Creator URLs for Grayjay's "import subscriptions" (the capability is detected from
 * this function existing). No followed-creators list was ever recorded (the Follows
 * page only loads the follows-latest video feed), so the followed creators are
 * derived from that feed: LIMITATION: a followed creator with no uploads inside the
 * pages scanned (MAX_FOLLOW_PAGES x PAGE_SIZE newest videos) is missed. Only the
 * main creator of each video counts, not collaborators.
 */
const MAX_FOLLOW_PAGES = 10;

/** Creator URLs of the videos' main creators that are not in seen yet (seen is updated). */
function newFollowedCreatorUrls(items, seen) {
    const urls = [];
    for (const item of items) {
        const slug = item && item.creatorTeamSlug;
        if (!slug || seen.has(slug))
            continue;
        seen.add(slug);
        urls.push(creatorPageUrl(slug));
    }
    return urls.filter(url => parseChannelUrl(url) !== null);
}

source.getUserSubscriptions = function () {
    requireSession();
    const urls = [];
    const seen = new Set();
    for (let page = 1; page <= MAX_FOLLOW_PAGES; page++) {
        const items = followsLatest(page);
        if (items.length === 0)
            break;
        urls.push(...newFollowedCreatorUrls(items, seen));
    }
    return urls;
};

// ----- Search --------------------------------------------------------------

source.searchSuggestions = function () {
    return [];
};

source.getSearchCapabilities = function () {
    return new ResultCapabilities([Type.Feed.Videos], [], []);
};

/** One page of /v10/search, which holds videos and (on the first page) creator teams. */
function searchPage(page, limit, query, extraParams = "") {
    const result = apiGet(`${HOST_CONTENT}/v10/search?p=${page}&l=${limit}&s=${qs(query ?? "")}${extraParams}`);
    return arrayOrEmpty(result);
}

source.search = function (query) {
    requireSession();
    // `l` does not behave as a strict limit (l=6 returned 35 items), so paging
    // stops on an empty page or one with nothing new.
    return newVideoPager((page) => searchPage(page, PAGE_SIZE, query));
};

/** True for a creator item of a mixed search result: a creatorTeamId but no mediaId. */
function isCreatorItem(item) {
    return Boolean(item) && isNil(item.mediaId) && !isNil(item.creatorTeamId);
}

/** Creator item of a mixed search result to PlatformAuthorLink, or null. */
function toCreatorAuthorLink(item) {
    if (!isCreatorItem(item))
        return null;
    return new PlatformAuthorLink(
        platformId(item.creatorTeamId),
        item.title ?? "",
        creatorPageUrl(item.creatorTeamSlug, item.creatorTeamId),
        findImage(item.images, ["thumbnail", "creator-badge", "logo", "packshot"]) ?? ""
    );
}

/**
 * Channel search pager. Creator teams appear only in the first page of /v10/search
 * (later pages hold videos), so paging continues only while a page adds creators
 * not seen before.
 */
class PepperboxChannelPager extends ChannelPager {
    constructor(fetchPage, page = 1, seen = new Set()) {
        const items = fetchPage(page) ?? [];
        const authors = takeUnseen(items.map(toCreatorAuthorLink), seen);
        super(authors, authors.length > 0, {});
        this.fetchPage = fetchPage;
        this.page = page;
        this.seen = seen;
    }

    nextPage() {
        return new PepperboxChannelPager(this.fetchPage, this.page + 1, this.seen);
    }
}

source.searchChannels = function (query) {
    requireSession();
    return new PepperboxChannelPager((page) => searchPage(page, 40, query));
};

// ----- Channels (creator teams) --------------------------------------------

// First path segments that are Pepperbox app routes, not creator slugs.
const RESERVED_ROUTES = new Set([
    "video", "season", "live", "search", "login", "logout", "register", "signup", "signin",
    "account", "latest", "browse", "shows", "show", "exclusive", "exclusives", "popular",
    "creators", "creator", "settings", "help", "about", "terms", "privacy", "contact",
    "faq", "support", "subscribe", "subscription", "subscriptions", "checkout", "pricing",
    "home", "watch", "watchlist", "history", "following", "follows", "profile", "preferences",
    "playlist", "playlists", "pages", "api", "assets", "tv", "devices", "gift", "redeem",
    "cookies", "legal", "press", "careers", "blog", "news", "forgot-password", "reset-password",
    "verify", "activate", "error", "not-found", "404", "maintenance"
]);

const RE_CHANNEL_URL = /^https?:\/\/(?:www\.)?pepperbox\.tv\/(?:creators\/([^/?#]+)|([^/?#]+))\/?(?:[?#].*)?$/i;

// Build artifacts and static files that can sit where a creator slug would.
const RE_ASSET_SLUG = /^chunk-|\.(js|css|ico|png|json|map|txt)$/i;

function isReservedSlug(slug) {
    return RESERVED_ROUTES.has(slug.toLowerCase());
}

function isReservedOrAssetSlug(slug) {
    return isReservedSlug(slug) || RE_ASSET_SLUG.test(slug);
}

/** The creator key of a URL match: {id} or {slug} from /creators/<key>, else {slug}, or null for a reserved slug. */
function creatorKeyFromMatch(m, isRejectedSlug) {
    if (m[1] !== undefined) {
        const key = decodeURIComponent(m[1]);
        return /^\d+$/.test(key) ? { id: key } : { slug: key };
    }
    const slug = decodeURIComponent(m[2]);
    return isRejectedSlug(slug) ? null : { slug: slug };
}

/** Parses a creator URL into {slug} or {id}, or null when it is not one. */
function parseChannelUrl(url) {
    const m = RE_CHANNEL_URL.exec(String(url ?? ""));
    return m ? creatorKeyFromMatch(m, isReservedOrAssetSlug) : null;
}

source.isChannelUrl = function (url) {
    return parseChannelUrl(url) !== null;
};

/** parseChannelUrl, or a ScriptException that names the URL. */
function parseChannelUrlOrThrow(url) {
    const parsed = parseChannelUrl(url);
    if (!parsed)
        throw new ScriptException("Not a Pepperbox creator URL: " + url);
    return parsed;
}

function fetchCreator(parsed) {
    if (parsed.id !== undefined)
        return apiGet(`${HOST_CONTENT}/v2/creatorteam/${qs(parsed.id)}`);
    return apiGet(`${HOST_CONTENT}/v2/creatorteam/slug/${qs(parsed.slug)}`);
}

/** fetchCreator, or a ScriptException when the response has no creator id. */
function lookupCreator(parsed, url) {
    const creator = fetchCreator(parsed);
    if (!creator || isNil(creator.id))
        throw new ScriptException("Pepperbox creator not found: " + url);
    return creator;
}

/** The numeric creator id of a parsed URL; slug URLs need one lookup. */
function creatorIdOf(parsed) {
    return parsed.id !== undefined ? parsed.id : fetchCreator(parsed).id;
}

/** The creator's mini details (followers, name, avatar), or null when unavailable (cosmetic data). */
function fetchCreatorMini(creatorId) {
    try {
        return apiGet(`${HOST_CONTENT_CACHE}/v2/creatorteam/${creatorId}/video-details`);
    } catch (e) {
        rethrowLoginLoss(e);
        return null;
    }
}

function followerCount(creatorId) {
    const mini = fetchCreatorMini(creatorId);
    return mini && typeof mini.followers === "number" ? mini.followers : -1;
}

function channelUrlAlternatives(canonical, creator) {
    const alternatives = [canonical, `${URL_WEB}/creators/${creator.id}`];
    return creator.slug ? alternatives.concat([`${URL_WEB}/${creator.slug}`]) : alternatives;
}

function toPlatformChannel(parsed, creator, subscribers) {
    const canonical = creatorPageUrl(parsed.slug, creator.id);
    return new PlatformChannel({
        id: platformId(creator.id),
        name: creator.displayName ?? "",
        thumbnail: findImage(creator.images, ["creator-badge", "logo"]),
        banner: findImage(creator.images, ["hero-web", "hero-web-slim", "hero-mobile"]),
        subscribers: toInt(subscribers, -1),
        description: htmlToText(creator.shortDescription),
        url: canonical,
        urlAlternatives: channelUrlAlternatives(canonical, creator),
        links: {}
    });
}

source.getChannel = function (url) {
    requireSession();
    const parsed = parseChannelUrlOrThrow(url);
    const creator = lookupCreator(parsed, url);
    return toPlatformChannel(parsed, creator, followerCount(creator.id));
};

const CHANNEL_ORDERS = { "Latest": "latest", "Popular": "popular", "Oldest": "oldest" };

// Tabs of the creator media endpoint that a sort order can select. Desktop's Videos tab passes "CHRONOLOGICAL".
const CHANNEL_TABS = ["latest", "popular", "oldest"];
const ORDER_TABS = Object.assign({ "CHRONOLOGICAL": "latest" }, CHANNEL_ORDERS);

source.getChannelCapabilities = function () {
    return new ResultCapabilities(
        [Type.Feed.Videos],
        Object.keys(CHANNEL_ORDERS),
        [new FilterGroup("Exclusives", [new FilterCapability("Exclusives only", "exclusives", "exclusives")], false, "exclusives")]
    );
};

/** True when the "Exclusives only" filter is on (the group value is a list or a single id). */
function wantsExclusives(filters) {
    const group = filters ? (filters["exclusives"] ?? filters["Exclusives"]) : null;
    return Array.isArray(group) ? group.includes("exclusives") : group === "exclusives";
}

/** The creator media tab for a sort order and filters. Unknown orders give "latest". */
function channelTab(order, filters) {
    if (wantsExclusives(filters))
        return "exclusives";
    const tab = ORDER_TABS[order] ?? String(order ?? "").toLowerCase();
    return CHANNEL_TABS.includes(tab) ? tab : "latest";
}

/** One page of a creator's media tab ("latest", "popular", "oldest", "exclusives"). */
function creatorMedia(creatorId, tab, page) {
    return mediaOf(apiGet(`${HOST_CONTENT}/v2/creatorteam/${qs(creatorId)}/media/${tab}?page=${page}`));
}

source.getChannelContents = function (url, type, order, filters) {
    requireSession();
    const parsed = parseChannelUrlOrThrow(url);
    const tab = channelTab(order, filters);
    const creatorId = creatorIdOf(parsed);
    return newVideoPager((page) => creatorMedia(creatorId, tab, page));
};

// ----- Creator tabs as playlists --------------------------------------------
//
// Grayjay Desktop's channel page has no sort or filter UI, so the Popular, Oldest
// and Exclusives tabs are exposed as channel playlists:
//   https://www.pepperbox.tv/{slug}/{popular|oldest|exclusives}
//   https://www.pepperbox.tv/creators/{id}/{popular|oldest|exclusives}

const PLAYLIST_TABS = [
    { tab: "popular", name: "Popular" },
    { tab: "oldest", name: "Oldest" },
    { tab: "exclusives", name: "Exclusives" }
];

const RE_PLAYLIST_URL = /^https?:\/\/(?:www\.)?pepperbox\.tv\/(?:creators\/([^/?#]+)|([^/?#]+))\/(popular|oldest|exclusives)\/?(?:[?#].*)?$/i;

/** Parses a creator tab URL into {slug|id, tab}, or null. */
function parsePlaylistUrl(url) {
    const m = RE_PLAYLIST_URL.exec(String(url ?? ""));
    const key = m ? creatorKeyFromMatch(m, isReservedSlug) : null;
    return key && Object.assign(key, { tab: m[3].toLowerCase() });
}

source.isPlaylistUrl = function (url) {
    return parsePlaylistUrl(url) !== null;
};

function creatorBase(parsed, creator) {
    return parsed.slug ? `${URL_WEB}/${encodeURIComponent(parsed.slug)}` : `${URL_WEB}/creators/${creator.id}`;
}

function creatorThumbnail(creator) {
    return findImage(creator.images, ["creator-badge", "logo"]) ?? "";
}

function creatorAuthorLink(creator, baseUrl) {
    return new PlatformAuthorLink(
        platformId(creator.id),
        creator.displayName ?? "",
        baseUrl,
        creatorThumbnail(creator)
    );
}

function toTabPlaylist(creator, base, author, t) {
    return new PlatformPlaylist({
        id: platformId(`${creator.id}:${t.tab}`),
        name: t.name,
        author: author,
        thumbnail: creatorThumbnail(creator),
        videoCount: -1,
        url: `${base}/${t.tab}`
    });
}

source.getChannelPlaylists = function (channelUrl) {
    requireSession();
    const parsed = parseChannelUrlOrThrow(channelUrl);
    // One lookup: the creator gives the id, name and image.
    const creator = lookupCreator(parsed, channelUrl);
    const base = creatorBase(parsed, creator);
    const author = creatorAuthorLink(creator, base);
    const items = PLAYLIST_TABS.map(t => toTabPlaylist(creator, base, author, t));
    return new PlaylistPager(items, false, {});
};

function toTabPlaylistDetails(parsed, creator) {
    const base = creatorBase(parsed, creator);
    const label = PLAYLIST_TABS.find(t => t.tab === parsed.tab).name;
    return new PlatformPlaylistDetails({
        id: platformId(`${creator.id}:${parsed.tab}`),
        name: `${creator.displayName ?? ""} – ${label}`,
        author: creatorAuthorLink(creator, base),
        thumbnail: creatorThumbnail(creator),
        videoCount: -1,
        url: `${base}/${parsed.tab}`,
        contents: newVideoPager((page) => creatorMedia(creator.id, parsed.tab, page))
    });
}

source.getPlaylist = function (url) {
    requireSession();
    const parsed = parsePlaylistUrl(url);
    if (!parsed)
        throw new ScriptException("Not a Pepperbox creator playlist URL: " + url);
    return toTabPlaylistDetails(parsed, lookupCreator(parsed, url));
};

// ----- In-channel search ---------------------------------------------------

source.getSearchChannelContentsCapabilities = function () {
    return new ResultCapabilities([Type.Feed.Videos], [], []);
};

source.searchChannelContents = function (channelUrl, query) {
    requireSession();
    const parsed = parseChannelUrlOrThrow(channelUrl);
    const creatorId = creatorIdOf(parsed);
    // Same endpoint as search(), limited to one creator team with ctid. Creator
    // items (no mediaId) are dropped by the video converter.
    return newVideoPager((page) => searchPage(page, PAGE_SIZE, query, `&ctid=${qs(creatorId)}`));
};

// ----- Video details & playback --------------------------------------------

const RE_VIDEO_URL = /^https?:\/\/(?:www\.)?pepperbox\.tv\/video\/(\d+)/i;

/** The media id of a video URL, or a ScriptException that names the URL. */
function parseVideoUrlOrThrow(url) {
    const m = RE_VIDEO_URL.exec(String(url ?? ""));
    if (!m)
        throw new ScriptException("Not a Pepperbox video URL: " + url);
    return m[1];
}

// ----- Recommendations (up next) -------------------------------------------

source.getContentRecommendations = function (url) {
    requireSession();
    const mediaId = parseVideoUrlOrThrow(url);
    const result = apiGet(`${HOST_CONTENT}/v11/recommendations/up-next/${mediaId}?count=${PAGE_SIZE}`);
    // A single page: up-next returns short pages (15 for count=20), so a short
    // page says nothing about further pages.
    return new VideoPager(toPlatformVideos(mediaOf(result)), false, {});
};

// ----- Comments ------------------------------------------------------------

function commentAuthor(c) {
    return new PlatformAuthorLink(
        platformId(firstDefined(c.uid, c.name, "")),
        c.name ?? "",
        "",
        c.avatarUrl ?? ""
    );
}

/**
 * Replies come inline in `comments`; there is no replies endpoint, so they travel in
 * `context` (plain JSON, which Grayjay serializes with the comment) and getSubComments
 * reads them back from there. Grayjay Desktop's engine keeps context as
 * Dictionary<string,string> and turns every non-string value into null, so replies
 * travel as a JSON string.
 */
function commentContext(c, mediaId, replies) {
    return { mediaId: String(mediaId), commentId: String(c.id), replies: JSON.stringify(replies) };
}

/** Comment (or reply) to PlatformComment. */
function toPlatformComment(c, mediaId) {
    const replies = arrayOrEmpty(c.comments);
    return new PlatformComment({
        contextUrl: videoUrl(mediaId),
        author: commentAuthor(c),
        message: c.message ?? "",
        rating: new RatingLikes(toInt(c.likes, 0)),
        date: toInt(parseDate(c.created), 0),
        replyCount: replies.length,
        context: commentContext(c, mediaId, replies)
    });
}

/** Comments of a video; the pinned/paged response may be {comments:[...]} or a bare array. */
function commentList(result) {
    if (Array.isArray(result))
        return result;
    return (result && Array.isArray(result.comments)) ? result.comments : [];
}

function commentsUrl(mediaId, lowestId) {
    const url = `${HOST_USER}/v3/comments/${qs(mediaId)}`;
    return lowestId === null ? url : `${url}?lowestcommentid=${qs(lowestId)}`;
}

/** Pinned comments are a nicety: any failure except a lost session gives none. */
function fetchPinnedComments(mediaId) {
    try {
        return commentList(apiGet(`${HOST_USER}/v3/comments/${qs(mediaId)}/pinned`));
    } catch (e) {
        rethrowLoginLoss(e);
        return [];
    }
}

/** The lowest numeric comment id of a page (the cursor for the next one), or null. */
function lowestCommentId(list) {
    const ids = list.map(c => c.id).filter(id => typeof id === "number");
    return ids.length ? Math.min(...ids) : null;
}

/**
 * One page of comments: {results, hasMore, next, pinnedIds}. The first page
 * (lowestId null) puts pinned comments first; later pages drop them.
 */
function loadCommentPage(mediaId, lowestId, pinnedIds) {
    const data = apiGet(commentsUrl(mediaId, lowestId)) ?? {};
    const list = commentList(data);
    const isFirst = lowestId === null;
    const pinned = isFirst ? fetchPinnedComments(mediaId) : [];
    const hiddenIds = isFirst ? pinned.map(c => c.id) : pinnedIds;
    const results = pinned.concat(list.filter(c => !hiddenIds.includes(c.id)))
        .map(c => toPlatformComment(c, mediaId));
    const next = lowestCommentId(list);
    return { results: results, hasMore: !data.lastPage && next !== null, next: next, pinnedIds: hiddenIds };
}

/**
 * Comment pager. Pages are newest first, 20 each; the next page is requested with
 * lowestcommentid = the lowest id of the previous page, and ends on lastPage.
 * Pinned comments are put first on page 1 and dropped from every page after.
 */
class PepperboxCommentPager extends CommentPager {
    constructor(mediaId, lowestId = null, pinnedIds = []) {
        const page = loadCommentPage(mediaId, lowestId, pinnedIds);
        super(page.results, page.hasMore, {});
        this.mediaId = mediaId;
        this.lowestId = page.next;
        this.pinnedIds = page.pinnedIds;
    }

    nextPage() {
        return new PepperboxCommentPager(this.mediaId, this.lowestId, this.pinnedIds);
    }
}

source.getComments = function (url) {
    requireSession();
    return new PepperboxCommentPager(parseVideoUrlOrThrow(url));
};

/** The replies carried in a comment's context: a JSON string (or already a list). Unreadable gives []. */
function parseReplies(raw) {
    if (typeof raw !== "string")
        return arrayOrEmpty(raw);
    try {
        return arrayOrEmpty(JSON.parse(raw));
    } catch {
        return [];
    }
}

source.getSubComments = function (comment) {
    requireLogin();
    const context = (comment && comment.context) ?? {};
    const replies = parseReplies(context.replies).map(r => toPlatformComment(r, context.mediaId ?? ""));
    return new CommentPager(replies, false, {});
};

source.isContentDetailsUrl = function (url) {
    return RE_VIDEO_URL.test(String(url ?? ""));
};

const SUBTITLE_NAMES = {
    en: "English", es: "Spanish", fr: "French", de: "German", it: "Italian", pt: "Portuguese",
    ru: "Russian", ja: "Japanese", ko: "Korean", zh: "Chinese", nl: "Dutch", pl: "Polish",
    sv: "Swedish", fi: "Finnish", da: "Danish", no: "Norwegian", cs: "Czech", tr: "Turkish"
};

/** "pt-BR" to "Portuguese"; unknown languages keep their code. */
function subtitleName(lang) {
    const base = lang.split(/[-_]/)[0].toLowerCase();
    return SUBTITLE_NAMES[base] ?? lang;
}

function toSubtitles(map) {
    const urls = map ?? {};
    return Object.keys(urls)
        .filter(lang => urls[lang])
        .map(lang => ({ name: subtitleName(lang), url: urls[lang], format: "text/vtt" }));
}

function detailThumbnails(metadataImages, poster) {
    const images = arrayOrEmpty(metadataImages).filter(i => i && i.url && i.url !== poster);
    const sources = images.map(i => new Thumbnail(i.url, toInt(i.height, 360)));
    if (poster)
        sources.unshift(new Thumbnail(poster, 720));
    return new Thumbnails(sources);
}

// Headers the site's player sends to the video CDN (no Authorization: the CDN does
// not use the Pepperbox session).
const CDN_HEADERS = {
    "Accept": "*/*",
    "Origin": URL_WEB,
    "Referer": `${URL_WEB}/`
};

function xmlDecode(str) {
    return String(str ?? "")
        .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

function xmlAttrs(tagText) {
    const attrs = {};
    const re = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let m;
    while ((m = re.exec(tagText)) !== null)
        attrs[m[1]] = xmlDecode(m[2] !== undefined ? m[2] : m[3]);
    return attrs;
}

function parseByteRange(str) {
    const m = /^\s*(\d+)\s*-\s*(\d+)\s*$/.exec(String(str ?? ""));
    return m ? { start: parseInt(m[1], 10), end: parseInt(m[2], 10) } : null;
}

function resolveUrl(base, ref) {
    if (/^https?:\/\//i.test(ref))
        return ref;
    const clean = String(base).replace(/[?#].*$/, "");
    if (ref.startsWith("/")) {
        const origin = /^(https?:\/\/[^/]+)/i.exec(clean);
        return origin ? origin[1] + ref : null;
    }
    return clean.substring(0, clean.lastIndexOf("/") + 1) + ref;
}

const RE_ADAPTATION_SET = /<AdaptationSet\b([^>]*?)(?:\/>|>([\s\S]*?)<\/AdaptationSet\s*>)/g;
const RE_REPRESENTATION = /<Representation\b([^>]*?)(?:\/>|>([\s\S]*?)<\/Representation\s*>)/g;
const RE_BASE_URL = /<BaseURL[^>]*>([^<]*)<\/BaseURL>/;
const RE_SEGMENT_BASE = /<SegmentBase\b([^>]*)>/;
const RE_INIT_RANGE = /<Initialization\b[^>]*\brange\s*=\s*"([^"]*)"/;

function emptyManifest() {
    return { duration: 0, video: [], audio: [] };
}

/** First capture group of re in text, or undefined. */
function firstGroup(re, text) {
    const m = re.exec(text);
    return m ? m[1] : undefined;
}

/** The part of an AdaptationSet before its first Representation (where a set-level BaseURL lives). */
function setHeader(inner) {
    const firstRep = inner.search(/<Representation\b/);
    return firstRep < 0 ? inner : inner.substring(0, firstRep);
}

/** Absolute URL of a Representation: its own BaseURL, else the set's. Null when there is none. */
function representationUrl(repInner, setBase, manifestUrl) {
    const baseMatch = RE_BASE_URL.exec(repInner) ?? setBase;
    return baseMatch ? resolveUrl(manifestUrl, xmlDecode(baseMatch[1]).trim()) : null;
}

function attrInt(value) {
    return toInt(parseFloat(value), 0);
}

function trackMimeType(rep, setAttrs) {
    return firstDefined(rep.mimeType, setAttrs.mimeType, "");
}

function buildTrack(url, rep, setAttrs, repInner) {
    const indexAttrs = xmlAttrs(firstGroup(RE_SEGMENT_BASE, repInner) ?? "");
    return {
        url: url,
        width: attrInt(rep.width),
        height: attrInt(rep.height),
        bandwidth: attrInt(rep.bandwidth),
        codecs: firstDefined(rep.codecs, setAttrs.codecs, ""),
        mimeType: trackMimeType(rep, setAttrs),
        initRange: parseByteRange(firstGroup(RE_INIT_RANGE, repInner)),
        indexRange: parseByteRange(indexAttrs.indexRange)
    };
}

/** One Representation match to {kind: "video"|"audio"|..., track}, or null without a usable BaseURL. */
function parseRepresentation(repMatch, setAttrs, setBase, manifestUrl) {
    const rep = xmlAttrs(repMatch[1]);
    const repInner = repMatch[2] ?? "";
    const url = representationUrl(repInner, setBase, manifestUrl);
    if (!url)
        return null;
    const mimeType = trackMimeType(rep, setAttrs);
    const kind = firstDefined(setAttrs.contentType, rep.contentType, mimeType.split("/")[0]);
    return { kind: kind, track: buildTrack(url, rep, setAttrs, repInner) };
}

function parseAdaptationSet(setMatch, manifestUrl) {
    const setAttrs = xmlAttrs(setMatch[1]);
    const inner = setMatch[2] ?? "";
    const setBase = RE_BASE_URL.exec(setHeader(inner));
    return Array.from(inner.matchAll(RE_REPRESENTATION))
        .map(rep => parseRepresentation(rep, setAttrs, setBase, manifestUrl))
        .filter(entry => entry !== null);
}

/**
 * Parses a DASH manifest (isoff-on-demand, one BaseURL per Representation) with
 * plain string matching, because Grayjay's JS engine has no XML parser. Comments
 * are dropped first: Pepperbox manifests begin with a packager comment.
 * @returns {{duration: number, video: Array, audio: Array}}
 *   Each track: {url, width, height, bandwidth, codecs, mimeType, initRange, indexRange}.
 *   Tracks without a usable BaseURL are skipped.
 */
function parseDashManifest(text, manifestUrl) {
    const xml = String(text ?? "").replace(/<!--[\s\S]*?-->/g, "");
    const root = /<MPD\b[^>]*>/i.exec(xml);
    if (!root)
        return emptyManifest();
    const entries = Array.from(xml.matchAll(RE_ADAPTATION_SET))
        .flatMap(set => parseAdaptationSet(set, manifestUrl));
    const tracksOf = (kind) => entries.filter(e => e.kind === kind).map(e => e.track);
    return {
        duration: parseIsoDuration(xmlAttrs(root[0]).mediaPresentationDuration),
        video: tracksOf("video").sort((x, y) => (y.height - x.height) || (y.bandwidth - x.bandwidth)),
        audio: tracksOf("audio").sort((x, y) => y.bandwidth - x.bandwidth)
    };
}

function isTextResponse(resp) {
    return Boolean(resp) && Boolean(resp.isOk) && typeof resp.body === "string";
}

/**
 * Downloads and parses the DASH manifest. Never throws except for a missing
 * login; any failure gives an empty result (duration 0, no tracks), so a slow or
 * odd CDN response cannot stop playback.
 */
function fetchDashManifest(dashUrl) {
    requireLogin();
    try {
        const resp = http.GET(dashUrl, CDN_HEADERS, false);
        return isTextResponse(resp) ? parseDashManifest(resp.body, dashUrl) : emptyManifest();
    } catch (e) {
        rethrowLoginLoss(e);
        log("Pepperbox: could not read the manifest");
        return emptyManifest();
    }
}

function cdnRequestModifier() {
    return { headers: Object.assign({}, CDN_HEADERS) };
}

/** Source fields shared by the per-track video and audio sources. */
function trackSourceFields(t, fallbackMime, licenseUri, duration) {
    return {
        url: t.url,
        bitrate: t.bandwidth,
        codec: t.codecs,
        container: t.mimeType || fallbackMime,
        duration: duration,
        licenseUri: licenseUri,
        requestModifier: cdnRequestModifier()
    };
}

function toVideoTrackSource(t, licenseUri, duration) {
    return new VideoUrlWidevineSource(Object.assign({
        name: t.height ? `${t.height}p` : "Video",
        width: t.width,
        height: t.height
    }, trackSourceFields(t, "video/mp4", licenseUri, duration)));
}

function toAudioTrackSource(t, licenseUri, duration) {
    return new AudioUrlWidevineSource(Object.assign({ name: "Audio" },
        trackSourceFields(t, "audio/mp4", licenseUri, duration)));
}

/**
 * Grayjay Desktop cannot play the manifest itself: its player's parser takes the
 * packager comment before <MPD> as the root element and fails. For Desktop, hand
 * over one source per track instead, and Desktop builds its own manifest (reading
 * the init/index ranges and PSSH from the MP4 files). Still Widevine, through
 * Pepperbox's license server. Returns null when the manifest has no usable video.
 */
function buildUnmuxedDescriptor(manifest, licenseUri, duration) {
    if (!manifest.video.length)
        return null;
    return new UnMuxVideoSourceDescriptor(
        manifest.video.map(t => toVideoTrackSource(t, licenseUri, duration)),
        manifest.audio.map(t => toAudioTrackSource(t, licenseUri, duration))
    );
}

function isDesktop() {
    return bridge.buildPlatform === "desktop";
}

/** The stream URLs for a video; throws when Pepperbox returns none (usually: no subscription). */
function fetchPlayback(mediaId) {
    const playback = apiGet(`${HOST_CONTENT}/v5/video/${mediaId}?platform=Web`) ?? {};
    if (!playback.dashUrl || !playback.widevineUrl)
        throw new ScriptException("Pepperbox returned no playable stream for this video (is a subscription needed?).");
    return playback;
}

/** The video's creator, or a generic "Pepperbox" author when the metadata has none. */
function detailsAuthor(meta) {
    if (isNil(meta.creatorTeamId))
        return new PlatformAuthorLink(platformId(""), "Pepperbox", URL_WEB, "");
    const mini = fetchCreatorMini(meta.creatorTeamId);
    return new PlatformAuthorLink(
        platformId(meta.creatorTeamId),
        fieldOr(mini, "displayName", ""),
        `${URL_WEB}/creators/${meta.creatorTeamId}`,
        fieldOr(mini, "avatarUrl", "")
    );
}

/** One DASH source for the whole manifest, for Grayjay's own player. */
function toDashSource(playback, duration) {
    // DRM goes through Pepperbox's own Widevine license server, as the site's
    // player does. Grayjay's player sends the license request to licenseUri.
    return new DashWidevineSource({
        name: "DASH",
        url: playback.dashUrl,
        licenseUri: playback.widevineUrl,
        duration: duration,
        // Segment and manifest requests made by Grayjay's proxy look like the site's player.
        requestModifier: cdnRequestModifier()
    });
}

/** Desktop gets one source per track when the manifest has any; everyone else the single DASH source. */
function pickVideoDescriptor(manifest, playback, duration) {
    const unmuxed = isDesktop() ? buildUnmuxedDescriptor(manifest, playback.widevineUrl, duration) : null;
    return unmuxed ?? new VideoSourceDescriptor([toDashSource(playback, duration)]);
}

function detailsMetaFields(mediaId, info, playback, duration) {
    const meta = info.metadata ?? {};
    return {
        id: platformId(mediaId),
        name: meta.title ?? "",
        thumbnails: detailThumbnails(info.images, playback.poster),
        datetime: toInt(parseDate(meta.datePublished), 0),
        duration: duration,
        isLive: false,
        description: htmlToText(meta.description || meta.shortDescription)
    };
}

function detailsPlaybackFields(manifest, playback, duration, pageUrl) {
    return {
        video: pickVideoDescriptor(manifest, playback, duration),
        subtitles: toSubtitles(playback.subtitles),
        // Desktop asks the details object, not the source, for "up next".
        getContentRecommendations: () => source.getContentRecommendations(pageUrl)
    };
}

function toPlatformVideoDetails(mediaId, info, playback, author, manifest) {
    const duration = toInt(manifest.duration, 0);
    const pageUrl = videoUrl(mediaId);
    return new PlatformVideoDetails(Object.assign(
        { author: author },
        detailsMetaFields(mediaId, info, playback, duration),
        detailsPlaybackFields(manifest, playback, duration, pageUrl),
        NO_PLAYBACK_STATE,
        pageUrls(pageUrl)
    ));
}

source.getContentDetails = function (url) {
    requireSession();
    announceSignIn();
    const mediaId = parseVideoUrlOrThrow(url);
    const info = apiGet(`${HOST_CONTENT_CACHE}/v3/metadata/${mediaId}`) ?? {};
    const playback = fetchPlayback(mediaId);
    const author = detailsAuthor(info.metadata ?? {});
    return toPlatformVideoDetails(mediaId, info, playback, author, fetchDashManifest(playback.dashUrl));
};

log("Pepperbox plugin loaded");
