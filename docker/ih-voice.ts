// IronHarness voice input for pi. Press the key (default ctrl+n) to start dictating, press it again to
// stop; the transcript is pasted into the prompt for you to review and send. The microphone and the
// transcription both live on the host: this only talks to voice.ih.internal, which IronHarness serves.
// Baked into the image (read-only); the user turns voice on/off on the host.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const BASE = "http://voice.ih.internal";
const KEY = process.env.IH_VOICE_KEY || "ctrl+n";

const ME = Math.random().toString(36).slice(2) + Date.now().toString(36); // lets the host tell agents apart

async function call(method: "GET" | "POST", path: string): Promise<any> {
	const res = await fetch(BASE + path, { method, headers: { "x-ih-agent": ME }, signal: AbortSignal.timeout(90_000) });
	const body: any = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(body?.error || `voice service returned ${res.status}`);
	return body;
}

export default function (pi: ExtensionAPI) {
	let recording = false;
	let busy = false;
	let poll: ReturnType<typeof setInterval> | undefined;
	let ticker: ReturnType<typeof setInterval> | undefined;
	let started = 0;
	let live = "";

	const status = (ctx: any, text?: string) => ctx.ui.setStatus("ih-voice", text);
	const stopTimers = () => { clearInterval(poll); clearInterval(ticker); poll = ticker = undefined; };
	const clock = () => { const s = Math.floor((Date.now() - started) / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
	const show = (ctx: any) => status(ctx, `● REC ${clock()} — ${KEY} to stop${live ? `  “${live.slice(-60)}”` : ""}`);

	async function begin(ctx: any) {
		try { await call("POST", "/start"); } catch (e: any) { ctx.ui.notify(`Voice: ${e.message}`, "error"); return; }
		recording = true; started = Date.now(); live = "";
		show(ctx);
		ticker = setInterval(() => show(ctx), 1000);
		let inflight = false;
		poll = setInterval(async () => { // live words while you speak; the final text comes from the whole recording
			if (inflight || !recording) return;
			inflight = true;
			try { const r = await call("GET", "/partial"); if (recording) { live = r.text || ""; show(ctx); } } catch {} finally { inflight = false; }
		}, 2500);
	}

	async function finish(ctx: any) {
		recording = false; stopTimers(); busy = true;
		status(ctx, "transcribing…");
		try {
			const r = await call("POST", "/stop");
			if (r.text) { ctx.ui.pasteToEditor(r.text + " "); ctx.ui.notify(`Voice: ${r.text.length} characters added to the prompt`, "info"); }
			else ctx.ui.notify("Voice: heard nothing", "warning");
		} catch (e: any) { ctx.ui.notify(`Voice: ${e.message}`, "error"); }
		finally { busy = false; status(ctx, undefined); }
	}

	async function toggle(ctx: any) {
		if (busy) return;
		if (recording) await finish(ctx); else await begin(ctx);
	}

	async function cancel(ctx: any) {
		if (!recording) return;
		recording = false; stopTimers();
		try { await call("POST", "/cancel"); } catch {}
		status(ctx, undefined); ctx.ui.notify("Voice: recording discarded", "info");
	}

	pi.registerShortcut(KEY as any, { description: "Start/stop voice dictation", handler: toggle });
	pi.registerCommand("voice", {
		description: "Voice dictation: /voice (start/stop), /voice cancel",
		handler: async (args, ctx) => (args.trim() === "cancel" ? cancel(ctx) : toggle(ctx)),
	});
	pi.on("session_shutdown" as any, async () => { if (recording) { recording = false; stopTimers(); try { await call("POST", "/cancel"); } catch {} } });
}
