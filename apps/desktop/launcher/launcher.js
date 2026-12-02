// The launcher: find the server, then hand the window to it. On start it tries, in order, the saved address,
// the local daemon (the Rust side offers it with its token) and the address this build was made for; the first
// that answers is saved, so a stale saved address mends itself. The local daemon's token rides in the URL
// fragment so the login form never shows; the web client logs in with it and drops it from the address at once.
const KEY = "sparring-daemon";
const RETRY_MS = 10000;

const $ = (id) => document.getElementById(id);
const form = $("connect");
const input = $("addr");
const statusLine = $("status");
const connecting = $("connecting");
const failed = $("failed");
const retrying = $("retrying");

let local; // { url, token } of the daemon on this Mac, if any
let candidates = []; // origins to try, in order
let busy = false;
let timer;

function saved() {
  try {
    return localStorage.getItem(KEY) || undefined;
  } catch {
    return undefined;
  }
}

function save(origin) {
  try {
    localStorage.setItem(KEY, origin);
  } catch {
    // Not remembering the address only means asking again next time.
  }
}

async function command(name) {
  try {
    return (await window.__TAURI__?.core.invoke(name)) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * An origin from what a person typed: a bare host or host:port, or a full address. Without a scheme, names
 * ending .ts.net get https (Tailscale Serve) and anything else http. Throws when it is not an address.
 */
function origin(raw) {
  const text = raw.trim();
  if (!text || /\s/.test(text)) throw new Error("empty");
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  const bare = text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  const host = bare.split(/[/?#]/)[0].replace(/:\d+$/, "").toLowerCase();
  const url = new URL(scheme ? text : `${host.endsWith(".ts.net") ? "https" : "http"}://${text}`);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("scheme");
  if (!url.hostname || !/^[a-z0-9._[\]:-]+$/i.test(url.hostname)) throw new Error("host");
  return url.origin;
}

/** The part shown to people: hostname:port, no scheme. */
function label(base) {
  return new URL(base).host;
}

/** What goes in the field: the short form when typing it back would give the same origin. */
function display(base) {
  return safe(label(base)) === base ? label(base) : base;
}

/** True when something answers at the address. The answer itself is opaque; reaching it is enough. */
async function reachable(base) {
  const stop = new AbortController();
  const t = setTimeout(() => stop.abort(), 4000);
  try {
    await fetch(`${base}/api/me`, { mode: "no-cors", cache: "no-store", signal: stop.signal });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

function show(which) {
  connecting.hidden = which !== "connecting";
  failed.hidden = which !== "failed";
}

function showForm(open) {
  form.hidden = !open;
  if (open) {
    input.focus();
    input.select();
  }
}

/** Try each candidate in turn; on the first answer save it and hand the window over. True when it did. */
async function attempt() {
  for (const base of candidates) {
    if (await reachable(base)) {
      save(base);
      const handoff = local && local.url === base ? `#token=${encodeURIComponent(local.token)}` : "";
      location.replace(`${base}/${handoff}`);
      return true;
    }
  }
  return false;
}

function fail() {
  $("failed-host").textContent = label(candidates[0]);
  show("failed");
  clearInterval(timer);
  timer = setInterval(() => void quietRetry(), RETRY_MS);
}

async function quietRetry() {
  if (busy) return;
  busy = true;
  retrying.classList.add("on");
  const ok = await attempt();
  if (!ok) retrying.classList.remove("on");
  busy = false;
}

async function run(list) {
  if (busy) return;
  busy = true;
  clearInterval(timer);
  candidates = list;
  $("connecting-host").textContent = label(list[0]);
  show("connecting");
  const ok = await attempt();
  busy = false;
  if (!ok) fail();
}

function unique(list) {
  return [...new Set(list.filter(Boolean))];
}

async function start() {
  local = await command("local_daemon");
  const built = await command("default_daemon");
  const savedBase = saved();
  const asked = new URLSearchParams(location.search).has("change");

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    let base;
    try {
      base = origin(input.value);
    } catch {
      statusLine.textContent = "That doesn't look like an address.";
      input.setAttribute("aria-invalid", "true");
      return;
    }
    statusLine.textContent = "";
    input.removeAttribute("aria-invalid");
    showForm(false);
    void run([base]);
  });
  input.addEventListener("input", () => {
    statusLine.textContent = "";
    input.removeAttribute("aria-invalid");
  });
  $("retry").addEventListener("click", () => void run(candidates));
  $("change").addEventListener("click", () => {
    input.value = display(candidates[0]);
    showForm(true);
  });

  const tries = unique([savedBase, local?.url, built].map((u) => (u ? safe(u) : undefined)));
  if (tries.length === 0) tries.push("http://127.0.0.1:7421");
  if (asked) {
    // Sparring > Change server: just the field, filled with the current address.
    input.value = display(tries[0]);
    show("none");
    candidates = tries;
    showForm(true);
  } else {
    await run(tries);
  }
}

function safe(u) {
  try {
    return origin(u);
  } catch {
    return undefined;
  }
}

void start();
