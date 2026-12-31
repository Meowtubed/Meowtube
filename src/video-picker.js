// Stands in for the Google Picker behind the post box's Video button. Built with DOM calls because the page enforces Trusted Types.
window.meowPickVideo = () => new Promise((resolve) => {
	const el = (tag, css, text) => Object.assign(document.createElement(tag), { textContent: text ?? "" }, { style: css });
	const clip = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap";
	const dialog = el("dialog", "box-sizing:border-box;width:min(930px,94vw);height:min(586px,90vh);max-width:none;max-height:none;padding:0;border:0;border-radius:4px;background:#e9eef8;color:#1f1f1f;font-family:Roboto,Arial,sans-serif;box-shadow:0 8px 32px #0006;flex-direction:column");
	dialog.setAttribute("aria-label", "Add an existing YouTube video");

	const head = el("div", "display:flex;align-items:center;gap:12px;padding:12px 16px 12px 22px");
	const icon = el("span", "width:32px;height:23px;border-radius:6px;background:#f00;display:grid;place-items:center;flex:none");
	icon.append(el("span", "border-left:9px solid #fff;border-block:5px solid transparent"));
	const search = el("input", "flex:1;min-width:0;height:42px;border:0;border-radius:21px;background:#dde3ed;color:inherit;font:14px Roboto,Arial,sans-serif;padding:0 20px");
	search.type = "search";
	search.placeholder = "Search all of YouTube or paste URL";
	search.setAttribute("aria-label", search.placeholder);
	const close = el("button", "width:36px;height:36px;border:0;border-radius:50%;background:none;color:inherit;font-size:24px;cursor:pointer;flex:none", "×");
	close.setAttribute("aria-label", "Close");
	head.append(icon, el("span", "font-size:20px;margin-right:6px", "Add an existing YouTube video"), search, close);

	const title = el("div", "padding:6px 18px 10px;font-size:13px");
	const list = el("div", "flex:1;overflow-y:auto;padding:0 16px 16px");
	dialog.append(head, title, list);

	let picked = null;
	const row = (video) => {
		const button = el("button", "display:flex;gap:14px;width:100%;margin-bottom:6px;padding:7px;text-align:left;background:#fff;color:inherit;border:1px solid #fff;border-radius:8px;font:13px Roboto,Arial,sans-serif;cursor:pointer");
		const thumb = el("span", "position:relative;width:135px;height:76px;flex:none;border-radius:6px;overflow:hidden;background:#000");
		const image = el("img", "width:100%;height:100%;object-fit:cover");
		image.alt = "";
		image.src = video.thumbnail.thumbnails[0].url;
		thumb.append(image, el("span", "position:absolute;right:4px;bottom:4px;padding:1px 4px;border-radius:4px;background:#000c;color:#fff;font-size:12px", video.lengthText.simpleText));
		const words = el("span", "min-width:0;padding-top:14px");
		words.append(
			el("div", clip, video.title.runs[0].text),
			el("div", `${clip};color:#444746;margin-top:4px`, `${video.ownerText.runs[0].text} • ${video.viewCountText.simpleText}`),
			el("div", `${clip};color:#444746;margin-top:8px`, video.descriptionSnippet.runs[0].text),
		);
		button.append(thumb, words);
		button.onclick = () => { picked = video; dialog.close(); };
		return button;
	};

	// Only the newest search may fill the list.
	let asked = 0, timer;
	const load = async () => {
		const mine = ++asked, query = search.value.trim();
		let videos, message;
		try {
			const response = await fetch(`/video-picker?q=${encodeURIComponent(query)}`);
			if (!response.ok) throw 0;
			videos = await response.json();
			message = videos.length ? "" : query ? "No videos found." : "You have no public videos yet.";
		} catch {
			videos = [];
			message = "Couldn't load videos. Try again.";
		}
		if (mine !== asked) return;
		title.textContent = query ? "Search results" : "My Channel";
		list.replaceChildren(...videos.map(row), ...(message ? [el("p", "padding:0 4px;font-size:14px", message)] : []));
	};
	search.oninput = () => { clearTimeout(timer); timer = setTimeout(load, 200); };
	close.onclick = () => dialog.close();
	dialog.onclose = () => { dialog.remove(); resolve(picked); };
	document.body.append(dialog);
	dialog.style.display = "flex";
	dialog.showModal();
	load();
});
