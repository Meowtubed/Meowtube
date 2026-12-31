# MeowTube

MeowTube serves YouTube's signed-out web client at `/` and the actual YouTube Studio client at `/studio`. Studio uses MeowTube accounts and the local SQLite database for channel and upload operations. YouTube still supplies the public client bundle, and the client currently targets the Studio build inspected on 2026-12-30.

## Run locally

Requirements: Bun 1.4 or newer and network access to YouTube.

```powershell
bun run start
```

Open <http://127.0.0.1:3000>. Create a local account at `/join`, then open `/studio`; Studio runs separately at <http://127.0.0.1:3001>. Both listeners share the same local accounts, database, and media directory. The default listener binds to loopback. Set `PORT`, `STUDIO_PORT`, or `HOST` to change it.

## Run with Docker (Linux)

Requirements: Docker with Compose, and network access to YouTube. Copy the whole project folder, including `data/studio/`.

```sh
cp .env.example .env      # set POSTGRES_PASSWORD
docker compose up -d --build
docker compose exec meowtube-web bun run admin <username>   # after joining at http://127.0.0.1:3000/join
```

| Service | What it does |
|---|---|
| `meowtube-db` | PostgreSQL |
| `meowtube-media` | Serves videos and pictures and takes uploads |
| `meowtube-web` | The main site, on port 3000 |
| `meowtube-studio-web` | Studio, on port 3001 |

There is no separate offline service: a server can't tell that a viewer lost their connection, so the check runs in the browser.

- Data lives in the `db` and `media` volumes. `docker compose down` keeps them; `down -v` deletes them.
- A new Docker install starts empty. Videos and accounts in `data/meowtube.sqlite` are not copied over.
- Without HTTPS, ports 3000 and 3001 must stay those numbers on both sides, because the two sites find each other by port.
- Only this computer can reach the site until you set `BIND=0.0.0.0`. Do that only with HTTPS on, or on a private network or VPN: without it passwords cross the network unencrypted. A public copy of YouTube with a sign-in form is also likely to be reported as phishing.

### HTTPS

Needs a domain name (an IP address has no `studio.` subdomain). Point both `DOMAIN` and `studio.DOMAIN` at the machine, then in `.env` uncomment `COMPOSE_FILE`, set `DOMAIN` and run `docker compose up -d --build`. This adds [Caddy](https://caddyserver.com) in front: the site is at `https://DOMAIN` and Studio at `https://studio.DOMAIN`. Sign-in is shared between them, which also means other subdomains of `DOMAIN` receive the session cookie.

- **A public domain** gets free Let's Encrypt certificates, renewed automatically. Set `BIND=0.0.0.0` and let ports 80 and 443 through the firewall.
- **A private name** such as `meowtube.home.arpa`, served by your own DNS, gets certificates from Caddy's own authority, so browsers warn until you trust it. Copy it out with `docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt .` and import it on each device. Without that, the offline reload page does not work.

## Local storage

- The main site (port 3000) is YouTube's own web client showing your videos: home, watch, search, channel pages, account menu.
- Views, likes, comments (with comment likes) and subscriptions are stored in the same database.
- Replies, comment deletion, comment sorting, filter chips, hover previews, Share, the "..." menus and device/dark/light themes work. Notifications (new uploads from subscriptions, comments, replies, new subscribers) are worked out from the database.
- Save to playlist (Watch later and your own private playlists), Report (videos and comments) and Not interested (with Undo) work from the menus.
- The admin panel at `/admin` handles reports, removes videos, posts and comments, and suspends accounts, and keeps a report history and an audit log. Each account has a profile page there for editing the name, handle, description and email, giving a Verified or Official Artist badge, and managing the account. `src/logo.svg` is the logo on both the panel and the main site (restart after changing it). Make an account an admin with `bun run admin <username>` (add `--remove` to take it back). Admins find the panel in the account menu.
- Admins can give copyright warnings and strikes and Community Guidelines warnings and strikes from a user's profile page. Each lasts 90 days, a third strike of one type suspends the account, and Community Guidelines strikes pause uploads for one week, then two. A strike on a video makes it private and marks it "Removed" in Studio until the strike is retracted. Creators can appeal from Studio (claim dispute, counter notification, Guidelines appeal), and admins grant or reject appeals under Appeals in the panel. A claim can block countries; the viewer's country comes from their location setting or browser language, so it is easy to get round. Users see theirs under Channel violations (`/violations`), which links to Studio's own strike pages. Studio's dashboard also shows its "Channel violations" card, which opens them. Studio has no copyright warning, so those appear only in the list. A copyright claim is not a strike: it puts a "Potential earning limitation" notice on one video in Studio's content list until retracted. A "Legal complaint" from the same form blocks one video in the listed countries until retracted. Taken-down videos keep their watch link and show why they are unavailable.
- Studio's video details page saves audience, age restriction, paid promotion, AI use, tags, languages, category, playlists, licence and the comment and like settings. On the site: comments off or made for kids closes comments, an age-restricted video needs a signed-in adult (an account with no year of birth counts as one), hidden like counts show "Like", paid promotion and AI use are labelled, and search looks at tags. The rest (category, languages, embedding, notify subscribers, comment moderation) is stored but changes nothing.
- Studio's Community tab lists comments on your videos, with reply, like, heart, pin, remove and hide. **Viewer posts** lists what others wrote on your channel, with like, comments, remove and hide (Heart and Dislike there aren't saved). **Mentions** lists others writing your @handle in comments, posts, or public videos' titles and descriptions.
- Channels have a Posts tab with YouTube's own post box: up to 5 pictures, image polls, text polls, quizzes, or a video (your own public ones, or search MeowTube or paste a link). Anyone signed in can write on a channel. Owners can schedule posts, and switch between Published, Scheduled and Archived. Posts can be liked, disliked, shared, commented on, reported, and archived or deleted by their author or the channel's owner. Each has its own page at `/post/<id>`. A strike that pauses uploads pauses posting.
- While there is no network, or the server stops answering, the main site shows YouTube's "Connect to the internet" screen (`src/offline.js`, and `src/sw.js` for pages that can't load at all), and comes back by itself. While a video or Short is open, only the player is covered.
- YouTube's app script is patched as it is proxied so its player accepts local videos. If YouTube ships a build the patch does not match, the server logs a warning and playback needs the patch updated (`patchAppScript` in `src/youtube-client.ts`).
- A square or vertical video of three minutes or less is a Short: it gets the Home shelf, the `/shorts` player, a channel tab and Studio's Shorts tab.
- Studio's Insights has Overview, Content, Audience, Research and Advanced mode, laid out from a scrubbed copy of real Studio's responses (`data/studio/insights.json`). Views, subscribers, watch time, thumbnail impressions, click-through rate, viewers, age, gender, country, device and traffic source are recorded here. Age, gender and country are optional and come from the viewer's **About you** page (account menu); without a chosen country the browser's language region is used. On a small instance a total can still identify a viewer. Advanced mode breaks numbers down by day, video or any of those five, and has the live subscriber count (past days only count people who are still subscribed). Research lists other channels' videos on this instance. Watch time and impressions start counting from when this was added.
- Studio's Settings are saved per account (country, keywords, currency, upload defaults). Community moderation settings are not stored. The Earn page shows the Partner Program requirements. There is nothing to apply to: an admin can use **Make Partner** on an account, which shows Studio's partner screen. No ads run and no money moves.
- A Partner earns 1 **MeowCoin** each time another signed-in person opens one of their videos (account menu > MeowCoins). It is play money: there is no way to buy, send, spend or cash it out.
- Your own video's watch page has Analytics and Edit video buttons. Promote and Ask are there for looks and only say they aren't available.
- On your videos you can heart, pin and remove comments, or hide someone from your channel; undo that under account menu > Hidden users.
- Channel pronouns are set in Studio > Customization and shown on the channel page, to everyone or only subscribers.
- Usernames and password hashes, sessions, and video metadata live in `data/meowtube.sqlite`.
- Uploaded video files are stored in `media/`.
- The local Studio JavaScript and CSS caches live in `data/studio/core.js` and `data/studio/studio-page.css`. They are in the repository; the database in `data/` is not.
- `data/studio/boot/` holds the static pieces of Studio's boot page (experiment flags, time zones, channel and dashboard templates) with no account data. `src/studio-client.ts` assembles them into the same page YouTube serves, and `src/local-app.ts` answers the `creator/*` API calls Studio makes. Studio's own screens render; nothing is replaced with a custom UI.
- Custom thumbnails, the channel picture and the banner are converted with `ffmpeg` and stored as JPEGs in the media directory. Channel name, handle, description, links and email are saved from Studio's Customization page.

The MeowTube login is separate from Google. It does not sign in to YouTube or publish videos to a Google channel.

## Configuration

- `HOST`: listener address (default `127.0.0.1`)
- `PORT`: listener port (default `3000`)
- `STUDIO_PORT`: Studio listener port (default `3001`; must differ from `PORT`)
- `DATABASE_PATH`: SQLite file (default `data/meowtube.sqlite`)
- `DATABASE_URL`: use this PostgreSQL database instead of SQLite (needs `libpq`; `LIBPQ` names the library if it isn't found)
- `SITE_DOMAIN`: serve the site at this name and Studio at `studio.` of it, behind a proxy that keeps the Host header and sends `X-Forwarded-Proto`
- `SERVICE`: `web`, `studio`, `media` or `all` (default). `MEDIA_URL` is where web and Studio send media requests; `MEDIA_PORT` is the media service's port (default `3002`)
- `MEDIA_DIR`: uploaded video directory (default `media`)
