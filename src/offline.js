// Covers the page with the client's own "Connect to the internet" screen while there is no network or the server is silent.
// While a video is being watched only the player is covered.
// Built with DOM calls because the page enforces Trusted Types.
(() => {
	const promo = () => {
		const element = document.createElement("ytd-background-promo-renderer");
		const data = {
			title: { simpleText: "Connect to the internet" }, bodyText: { simpleText: "You're offline. Check your connection." },
			icon: { iconType: "OFFLINE_NO_CONTENT" }, style: { value: "BACKGROUND_PROMO_STYLE_TYPE_FULL_HEIGHT" },
			ctaButton: { buttonRenderer: { style: "STYLE_SUGGESTIVE", size: "SIZE_SMALL", text: { simpleText: "Retry" } } },
		};
		return [element, () => { element.data = data; }];
	};

	// Draws the screen out of sight to borrow its picture.
	const art = async () => {
		const app = document.querySelector("ytd-app");
		if (!app) return;
		const holder = document.createElement("div");
		holder.style.cssText = "position:fixed;left:-9999px;top:0";
		const [element, fill] = promo();
		holder.append(element);
		app.append(holder);
		fill();
		for (let tries = 0; tries < 40 && !element.querySelector("svg"); tries++) await new Promise((resolve) => setTimeout(resolve, 50));
		const picture = element.querySelector("svg")?.cloneNode(true);
		holder.remove();
		return picture;
	};

	let box, playing = [];
	const player = () => {
		const host = location.pathname === "/watch" ? document.querySelector("#movie_player") : location.pathname.startsWith("/shorts/") ? document.querySelector("#shorts-player") : null;
		// An unavailable video hides its player, so the whole page is covered instead.
		return host?.offsetHeight ? host : null;
	};
	const retry = async () => {
		const inside = box?.player;
		if (await check() && (!inside || inside.querySelector("video")?.error)) location.reload();
	};
	const inPlayer = (host) => {
		const cover = document.createElement("div");
		cover.style.cssText = "position:absolute;inset:0;z-index:1000;display:flex;flex-wrap:wrap;align-content:center;align-items:center;justify-content:center;gap:32px;padding:16px;background:#000;color:#fff;font-family:Roboto,Arial,sans-serif;cursor:default";
		const picture = document.createElement("div");
		picture.style.cssText = "width:min(30%,260px)";
		const column = document.createElement("div");
		column.style.cssText = "display:flex;flex-direction:column;align-items:flex-start;gap:16px";
		const text = document.createElement("div");
		text.style.cssText = "font-size:20px;line-height:28px";
		text.textContent = "You're offline. Check your connection.";
		const button = document.createElement("button");
		button.type = "button";
		button.textContent = "Retry";
		button.style.cssText = "height:36px;padding:0 16px;border:0;border-radius:18px;background:#f1f1f1;color:#0f0f0f;font:500 14px Roboto,Arial,sans-serif;cursor:pointer";
		column.append(text, button);
		cover.append(picture, column);
		// The player treats a click or key on itself as play/pause.
		for (const type of ["click", "dblclick", "mousedown", "keydown"]) cover.addEventListener(type, (event) => event.stopPropagation());
		button.addEventListener("click", retry);
		host.append(cover);
		art().then((svg) => {
			if (!svg) return;
			svg.style.cssText = "width:100%;height:auto";
			picture.append(svg);
		});
		return cover;
	};
	const fullPage = (app) => {
		const cover = document.createElement("div");
		cover.style.cssText = "position:fixed;top:56px;right:0;bottom:0;z-index:2020;display:flex;align-items:center;justify-content:center;background:var(--yt-spec-base-background,#fff);color:var(--yt-spec-text-primary,#0f0f0f)";
		const style = document.createElement("style");
		style.textContent = "html[dark] #meow-offline{background:#0f0f0f!important;color:#f1f1f1!important}html:not([dark]) #meow-offline{background:#f9f9f9!important;color:#0f0f0f!important}#meow-offline :is(.promo-title,.promo-body-text){color:inherit!important}#meow-offline button{border:1px solid #3ea6ff!important;border-radius:2px!important;text-transform:uppercase}";
		const [element, fill] = promo();
		cover.append(style, element);
		app.append(cover);
		fill();
		cover.addEventListener("click", (event) => { if (event.target.closest("button")) retry(); });
		return cover;
	};

	const place = () => { if (box && !box.player) box.style.left = `${document.querySelector("ytd-page-manager")?.getBoundingClientRect().left ?? 0}px`; };
	const show = () => {
		const app = document.querySelector("ytd-app");
		const host = player();
		if (!app || (box && box.player === host)) return;
		box?.remove();
		playing.push(...[...document.querySelectorAll("video")].filter((video) => !video.paused));
		for (const video of playing) video.pause();
		box = host ? inPlayer(host) : fullPage(app);
		box.player = host;
		box.id = "meow-offline";
		box.setAttribute("role", "alert");
		place();
	};
	const hide = () => {
		if (!box) return;
		box.remove();
		box = undefined;
		for (const video of playing.splice(0)) video.play().catch(() => {});
	};

	const check = async () => {
		const up = navigator.onLine && await fetch("/healthz", { cache: "no-store", signal: AbortSignal.timeout(8000) }).then((r) => r.ok, () => false);
		up ? hide() : show();
		return up;
	};
	addEventListener("offline", check);
	addEventListener("online", check);
	addEventListener("resize", place);
	document.addEventListener("yt-navigate-finish", () => { if (box) show(); });
	document.addEventListener("visibilitychange", check);
	setInterval(() => { if (document.visibilityState === "visible") check(); }, 5000);

	// The service worker shows this screen when a page can't load at all. It borrows the picture from here, while the client is loaded.
	// The page's Trusted Types rule wants the address vouched for.
	try {
		const trusted = window.trustedTypes?.createPolicy("meow-offline", { createScriptURL: (url) => url });
		navigator.serviceWorker?.register(trusted ? trusted.createScriptURL("/sw.js") : "/sw.js").catch((error) => console.warn("Offline page unavailable", error));
	} catch (error) {
		console.warn("Offline page unavailable", error);
	}
	const keepArt = async () => {
		if (!window.caches || await caches.match("/offline-art")) return;
		const picture = (await art())?.outerHTML;
		if (picture) await (await caches.open("meow-offline")).put("/offline-art", new Response(picture, { headers: { "content-type": "image/svg+xml" } }));
	};
	addEventListener("load", () => setTimeout(keepArt, 3000));
})();
