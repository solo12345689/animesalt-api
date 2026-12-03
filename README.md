# Anime Scraper API

A fast, developer-friendly REST API built with **TypeScript**, **Express**, and **Cheerio** for scraping anime feeds, A–Z archives, language and genre listings, series/movie metadata, seasonal episode lists, direct stream extraction, and CORS-enabled HLS/MP4 proxying.

---

## Getting Started

### 1. Prerequisites
- **Node.js** 20+ (tested on Node 26)
- **npm**

### 2. Installation
```bash
npm install
```

### 3. Run the Server
Development mode (with auto-reload):
```bash
npm run dev
```

Production mode:
```bash
npm start
```

The server runs on `http://127.0.0.1:8000` (or `$PORT` if set).

### 4. Type Check
```bash
npm run typecheck
```

---

## Interactive Testing Dashboard
- **Root Console (`http://127.0.0.1:8000/`)**: Built-in API playground served from `dashboard.html` with pre-filled parameters, live requests, and syntax-highlighted JSON output.

---

## Endpoint Pipeline Workflow

```mermaid
graph TD
    A[1. Discovery: Home, A-Z, Language, or Search] -->|Extracts anime slug| B[2. Metadata: GET /api/anime/slug]
    B -->|Extracts season_id e.g. 1988:1| C[3. Episodes: GET /api/anime/slug/episodes]
    C -->|Extracts episode slug e.g. baki-1x1| D[4. Streams: GET /api/watch/episode_slug]
    D -->|Returns proxied HLS/MP4 URLs| E[5. Play directly in Artplayer / video element]
```

### Step 1: Discover Anime (Get `slug`)
- **Home Feed**: `GET /api/home`
- **A–Z Archive**: `GET /api/az-list?letter=B&page=1`
- **Language Feed**: `GET /api/language/hindi?page=1`
- **Search**: `GET /api/search/instant?query=naruto` or `GET /api/search/advanced?genre[]=horror`

### Step 2: Get Season IDs (Get `postId` / `season_id`)
- `GET /api/anime/baki`
- Extract `postId` (e.g. `"1988"`) or a `season_id` from `seasons` (e.g. `"1988:1"`).

### Step 3: Fetch Episodes (Get episode `slug`)
- `GET /api/anime/baki/episodes?postId=1988:1&page=1&order=asc`
- Extract `slug` from an episode in `episodes` (e.g. `"baki-1x1"`).

### Step 4: Resolve Direct Proxied Video Links
- `GET /api/watch/baki-1x1`
- Returns resolved HLS (`.m3u8`) and MP4 stream links routed through `/api/proxy` with no iframe wrappers.

---

## API Endpoints

### 1. Home Feed
- **Route**: `GET /api/home`
- **Response**: `genres`, `spotlights`, `latest_episodes`, `top_airing`, `most_popular`, `completed_series`, `latest_movies`, `upcoming`, `popular_today`, `popular_weekly`, `popular_monthly`.

### 2. A–Z List
- **Route**: `GET /api/az-list`
- **Query Parameters**:
  - `letter` (Required): `A`–`Z`, `0-9`, `other`, or `all`
  - `page` (Optional): Page number (default `1`)

### 3. Audio Languages
- **List All Languages**: `GET /api/languages`
  - Supported slugs: `hindi`, `tamil`, `telugu`, `english`, `japanese`, `bengali`, `malayalam`, `kannada`
- **Get Language Feed**: `GET /api/language/{slug}?page=1`

### 4. Anime Details & Recommendations
- **Details**: `GET /api/anime/{slug}`
- **Recommendations**: `GET /api/anime/{post_id}/recommendations`

### 5. Episodes List
- **Route**: `GET /api/anime/{slug}/episodes`
- **Query Parameters**:
  - `postId` (Required): Post/season ID (e.g. `1988:1` or `1988`)
  - `page` (Optional): Page number (default `1`)
  - `order` (Optional): `asc` or `desc` (default `asc`)

### 6. Watch Streams
- **Route**: `GET /api/watch/{episode_slug}`
- **Description**: Resolves embed sources into direct proxied HLS/MP4 stream URLs (`servers` and `streams`).

### 7. Direct Stream Extractor
- **Route**: `GET /api/extract`
- **Query Parameters**:
  - `url` (Required): Embed/iframe URL to extract direct `.m3u8` / `.mp4` streams from.

### 8. HLS / MP4 CORS Proxy
- **Route**: `GET /api/proxy` (alias: `GET /m3u8-proxy`)
- **Query Parameters**:
  - `url` (Required): Target `.m3u8` playlist or video URL
  - `referer` (Optional): `Referer` header to forward upstream
- **Description**: Rewrites `.m3u8` master/variant playlists to route segments through the proxy and streams MP4/segment responses with `Range` and CORS (`Access-Control-Allow-Origin: *`) support.

### 9. Search
- **Instant Search**: `GET /api/search/instant?query=naruto`
- **Advanced Search**: `GET /api/search/advanced`
  - `q` (Optional): Search keyword
  - `genre[]` (Optional): Genre slug (e.g. `horror`, `action`, `isekai`)
  - `page` (Optional): Page index (default `1`)

### 10. Random Anime
- **Route**: `GET /api/random`
- **Description**: Returns a random anime `{ title, slug, poster }` from the A–Z catalog.

---

## Cloud Deployment

Set the `PORT` environment variable (the server defaults to `8000` on `127.0.0.1` or `PORT` if provided):
- **Build Command**: `npm install`
- **Start Command**: `npm start`
