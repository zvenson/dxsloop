// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Leo Kuroshita (@kurogedelic), Hügelton Instruments
//
// The FM-1 USB-MIDI update protocol (M-UPGRADE compatible) over WebMIDI.
// Step 1: the running firmware reads parts of the package and stages the update
// loader. Step 2: the loader reads the whole image and writes it. In both steps
// the device sends cmd 0x30 read requests on the logical image and we answer.

const HS_QUERY = [0xF0, 0x00, 0x32, 0x45, 0x00, 0x00, 0x00, 0x40, 0x7F, 0xF7];
// (22.12.2026, fabianv78: GOA1 showed as "FM-1_604", its identity is FM-1_6041) firmwares on fm1-base / felucca-bsp's
// chip/ota.c answer HS_QUERY with three digits only (M-UPGRADE 3.11 refuses more) and this query, body 01, with their
// whole identity – fm1-base's web/fm1ota.js handshake() asks the same way (HS_FULL). M-VAVE's firmware, the update
// loaders and older builds don't answer it
const HS_FULL = [0xF0, 0x00, 0x32, 0x45, 0x08, 0x00, 0x00, 0x40, 0x00, 0x7E, 0x01, 0xF7];
const UPGRADE = [0xF0, 0x22, 0x24, 0x35, 0x7F, 0xF7];
const MAXDATA = 512;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const IS_OTA = (id) => /^ota-/i.test(id.model);
// the update loader of SLOOP / Felucca packages ("ota-FM-1_9XX"). A device left in the update mode of another
// firmware (the stock updater's loader) is never written: its loader may lay the image out differently.
export const OUR_LOADER = (id) => /^ota-FM-1_9\d\d$/i.test(id.text);
// the MIDI ports the installer may probe (never other gear): the FM-1 under SLOOP / Felucca ("Felucca"), under
// CLIPPER ("Clipper"), under a firmware named after itself ("SLOOP", "ETCH", "JIANT"), the update loaders (also by the
// name an earlier one left: macOS keeps a device's port name, a loader then shows as "JIANT Update"), and the names
// Windows / macOS give the stock firmware (as SLOOP 2.6's fm1ota.js)
// (27.11.2026) and the names fm1-base's finder knows (charlesvestal/fm1-base web/fm1ports.js PORT_NAMES): "fm1" (the Open
// firmware's "FM1 Community", fm1-base apps such as "fm1-radio"), "optimist", "melodee", "loom-8" / "loom8"
export const FM1_PORT = /fm-1|fm1|felucca|sloop|clipper|etch|jiant|ota|update|composite|sinco|usb-midi|vibe fm link|pocket fm|optimist|melodee|loom-?8/i;
// devices that are an FM-1 under another name (22.11.2026): the Donner Pocket FM is the FM-1's board (DX7 MB V07, same
// JieLi chip) with the stock firmware renamed ("POCKET FM_015" = FM-1_015); its port is "POCKET FM Midi" (Laurent Stuber)
const SAME_HW = { "POCKET FM": "FM-1" };
const hw = (model) => SAME_HW[(model || "").toUpperCase()] || model;
// the ports the visitor said are their FM-1 (a firmware that names its port after itself, unknown here): asked only after a
// click on that port's name, never on its own; the page keeps them (localStorage) and fills this set
export const CHOSEN = new Set();
export const MAY_PROBE = (name) => FM1_PORT.test(name || "") || CHOSEN.has(name || "");
// the ports of a MIDIInputMap / MIDIOutputMap as an array: by forEach, as iOS Web MIDI apps (Web MIDI Browser)
// hand out maps whose values() is no iterable, so [...map.values()] and for..of throw there
// (some hand the arguments over as (key, port): the port is whichever is an object)
export const ports = (map) => { const a = []; map.forEach((x, y) => a.push(x && typeof x === "object" ? x : y)); return a; };

// errors carry a code the pages translate: notfound, model, stopped, noloader, lost, noreturn,
// mismatch (detail: the identity the device reports), badreq, foreign (detail: the loader's identity)
function fail(code, msg, detail = "") { const e = new Error(msg); e.code = code; e.detail = detail; return e; }

export function pack7(data) {
  const out = []; let acc = 0, nb = 0;
  for (const b of data) {
    acc |= b << nb; nb += 8;
    while (nb >= 7) { out.push(acc & 0x7F); acc >>>= 7; nb -= 7; }
  }
  if (nb) out.push(acc & 0x7F);
  return out;
}

export function unpack7(s) {
  const out = []; let acc = 0, nb = 0;
  for (const b of s) {
    acc |= (b & 0x7F) << nb; nb += 7;
    while (nb >= 8) { out.push(acc & 0xFF); acc >>>= 8; nb -= 8; }
  }
  return out;
}

function response(addr, data, fl = 0) {
  const len = data.length;
  const body = [0x00, 0x59, 0x30, (len + 8) & 0xFF, ((len + 8) >> 8) & 0xFF, 0, fl,
    addr & 0xFF, (addr >>> 8) & 0xFF, (addr >>> 16) & 0xFF, (addr >>> 24) & 0xFF,
    len & 0xFF, (len >> 8) & 0xFF, 0, ...data];
  let s = 0;
  for (let i = 6; i < body.length; i++) s += body[i];
  body.push(~s & 0xFF);
  return [0xF0, ...pack7(body), 0xF7];
}

function parseRequest(pkt) {
  if (pkt[0] !== 0xF0 || pkt[pkt.length - 1] !== 0xF7) return null;
  const u = unpack7(pkt.slice(1, -1));
  if (u.length !== 15 || u[0] !== 0 || u[1] !== 0x59 || u[2] !== 0x30) return null;
  let s = 0;
  for (let i = 6; i < 14; i++) s += u[i];
  if ((~s & 0xFF) !== u[14]) return null;
  return { fl: u[6], addr: (u[7] | (u[8] << 8) | (u[9] << 16) | (u[10] << 24)) >>> 0, len: u[11] | (u[12] << 8) | (u[13] << 16) };
}

function parseIdentity(pkt) {
  const d = unpack7(pkt.slice(1, -1));
  if (d.length !== 34 || d[0] !== 0 || d[1] !== 0x59 || d[2] !== 0x11) return null;
  const txt = String.fromCharCode(...d.slice(6, 33)).replace(/\0+$/, "");
  const m = /^([^_]+)_(\d+)$/.exec(txt);
  return m ? { text: txt, model: m[1], version: parseInt(m[2], 10) } : null;
}

// m-bootloader (jvitkauskas/m-bootloader, MIT; docs/SPEC.md 11.6): its MIDI MODE answers the update protocol as the
// update loaders do ("ota-FM-1_900"), so a .fwsc goes on through it as through Felucca's loader (resume). Besides, it
// answers 0x12 (who it is: "MBOOT", the chip key, the flash's size) and 0x23 (raw flash, 512 bytes a read: the backup).
// The frame: 00 59, the command, a 24-bit body length, the body, the complement of the body's byte sum, 8-to-7 packed
export function frame(cmd, body) {
  const raw = [0x00, 0x59, cmd, body.length & 0xFF, (body.length >> 8) & 0xFF, (body.length >> 16) & 0xFF, ...body];
  let s = 0;
  for (const b of body) s += b;
  raw.push(~s & 0xFF);
  return [0xF0, ...pack7(raw), 0xF7];
}
const le32 = (a, i) => (a[i] | (a[i + 1] << 8) | (a[i + 2] << 16) | (a[i + 3] << 24)) >>> 0;
// the 0x12 answer: MBOOT, protocol, kind (1 the bootloader, 2 its RAM stage), flags, chip key (u16), capacity (u32),
// JEDEC ID (u32), the flash's unique ID (8), two zeros, the version as text
function parseMboot(m) {
  if (m.length < 36 || m[1] !== 0x59 || m[2] !== 0x12 || String.fromCharCode(...m.slice(6, 11)) !== "MBOOT") return null;
  let v = "";
  for (let i = 34; i < m.length - 1 && m[i]; i++) v += String.fromCharCode(m[i]);
  return { protocol: m[11], kind: m[12], key: m[14] | (m[15] << 8), capacity: le32(m, 16) || 0x100000, jedec: le32(m, 20), version: v };
}

// the parts of a package besides the app (flash.bin, type 0) and its update loader (ota.bin, type 100): JIANT's bt.bin,
// LOOM's and Melodee's res.bin … m-bootloader's MIDI MODE writes flash.bin alone (SPEC 11.6), only the firmware's own
// loader writes these – so after an install through MIDI MODE the page installs once more from the firmware (2.12.2026,
// JIANT: "BLUETOOTH PART MISSING"). image: the logical image (fm1pkg.js); the header and the entries are ENC'd with 0xFFFF
export function extraParts(image) {
  const dec = (off, n) => {
    const b = image.slice(off, off + n);
    let k = 0xFFFF;
    for (let i = 0; i < b.length; i++) { b[i] ^= k & 0xFF; k = k & 0x8000 ? ((k << 1) ^ 0x1021) & 0xFFFF : (k << 1) & 0xFFFF; }
    return b;
  };
  if (image.length < 0x40) return [];
  const h = dec(0, 64), n = h[8] | (h[9] << 8), out = [];
  for (let i = 0; i < n && i < 11 && 0x40 + 80 * i + 80 <= image.length; i++) {
    const e = dec(0x40 + 80 * i, 80), type = e[0] | (e[1] << 8);
    if (type !== 0 && type !== 100) out.push(String.fromCharCode(...e.subarray(64, 80)).replace(/[\0 ]+$/, ""));
  }
  return out;
}

// one MIDI in/out pair with a SysEx queue
class Link {
  constructor(input, output) {
    this.input = input; this.output = output; this.q = []; this.waiter = null;
    input.onmidimessage = (ev) => {
      if (ev.data[0] !== 0xF0) return;
      this.q.push(Array.from(ev.data));
      if (this.waiter) { const w = this.waiter; this.waiter = null; w(); }
    };
  }
  get lost() { return this.input.state === "disconnected" || this.output.state === "disconnected"; }
  // false when the port is gone (unplugged): WebMIDI throws on a disconnected output
  send(bytes) {
    try { this.output.send(bytes); return true; } catch (_) { return false; }
  }
  drain() { this.q.length = 0; }
  async read(ms) {
    if (!this.q.length) {
      let tm;
      await Promise.race([new Promise((r) => { this.waiter = r; }), new Promise((r) => { tm = setTimeout(r, ms); })]);
      clearTimeout(tm);
      this.waiter = null;
    }
    return this.q.shift() || null;
  }
  // closes the ports for real (not only the listener): Windows Chromium 155 keeps an open port's handle across the FM-1's
  // restart into the loader, the loader then never answers on it ("noloader") and closing the tab hangs the browser.
  // The last answer leaves first (close drops what is still queued); ports without close() (iOS Web MIDI apps) are left
  async close() {
    this.input.onmidimessage = null;
    const ps = [this.input, this.output].filter((p) => p && typeof p.close === "function");
    if (!ps.length) return;
    await sleep(100);
    await Promise.all(ps.map((p) => Promise.resolve().then(() => p.close()).catch(() => {})));
  }
}

// one query, its identity answer within ms -> the identity, null (no answer), false (the port is gone)
// (hsAsk, not ask: this file is inlined into the hub page, whose own ask() is the install dialog – the same name overwrote it, "Install undefined", 22.12.2026)
async function hsAsk(link, query, ms) {
  if (!link.send(query)) return false;
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const p = await link.read(end - Date.now());
    if (!p) break;
    const id = parseIdentity(p);
    if (id) return id;
  }
  return null;
}

async function handshake(link, tries = 3) {
  link.drain();
  for (let t = 0; t < tries; t++) {
    const id = await hsAsk(link, HS_QUERY, 1000);
    if (id === false) return null;
    if (id === null) continue;
    // three digits: perhaps the short answer of a firmware on fm1-base – its whole identity, if it tells it (the same
    // model, beginning with the short one); not asked of an update loader or of M-VAVE's own firmware (FM-1_0dd)
    if (/^ota-/i.test(id.model) || !/^[^_]+_\d{3}$/.test(id.text) || /_0\d\d$/.test(id.text)) return id;
    const full = await hsAsk(link, HS_FULL, 600);
    return full && full.model === id.model && full.text.startsWith(id.text) ? { ...full, short: id.text } : id;   // (short: what it answered first)
  }
  return null;
}

export class Updater {
  constructor(access, log) {
    this.access = access;
    this.log = log || (() => {});
  }

  // every in/out pair with the same port name that answers the handshake
  async find(filter) {
    const outs = ports(this.access.outputs);
    for (const input of ports(this.access.inputs)) {
      if (input.state === "disconnected") continue;
      if (!MAY_PROBE(input.name)) continue;            // never probe other gear (only what the visitor chose)
      const output = outs.find((o) => o.name === input.name) || (outs.length === 1 ? outs[0] : null);
      if (!output) continue;
      try { await input.open(); await output.open(); } catch (_) { continue; }
      const link = new Link(input, output);
      const id = await handshake(link, 2);
      if (id && (!filter || filter(id))) return { link, id, name: input.name };
      await link.close();
    }
    return null;
  }

  // the MIDI inputs the installer skipped (another name): the page offers them, one click each, as "this is my FM-1"
  others() {
    return [...new Set(ports(this.access.inputs).filter((p) => p.state !== "disconnected" && p.name && !MAY_PROBE(p.name)).map((p) => p.name))];
  }

  // the MIDI inputs there are, for the "not found" message: " (MIDI: a, b)" (a port the installer skipped shows)
  seen() {
    const names = ports(this.access.inputs).filter((p) => p.state !== "disconnected").map((p) => p.name || "?");
    return names.length ? ` (MIDI: ${names.join(", ")})` : " (MIDI: none)";
  }

  // the device back from the loader as the package's firmware (18.11.2026): a firmware on fm1-base answers with its short
  // identity (NAME_ddd, the package's beginning) while it still starts, the whole one a moment later (Charles Vestal's
  // fm1_install b8e43f7); FRASIL 3.3's first start can take a few seconds (Styves). Another answer is asked again for up
  // to 20 s; the short one that begins the package's is the same firmware
  async backAs(product, ms) {
    // (22.12.2026, HS_FULL) and a whole identity that begins with a package's three digits (a card listed by its short one)
    const same = (t) => t === product || (/^[^_]+_\d{3}$/.test(t) && product.startsWith(t)) || (/^[^_]+_\d{3}$/.test(product) && t.startsWith(product));
    let back = await this.waitFor((id) => !IS_OTA(id), ms);
    const end = Date.now() + 20000;
    while (back && back.id.text !== product && Date.now() < end) {
      back.link.close();
      await sleep(2000);
      back = (await this.waitFor((id) => !IS_OTA(id), 5000)) || back;
    }
    if (back && same(back.id.text)) back.id = { ...back.id, text: product };
    return back;
  }

  async waitFor(filter, ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const dev = await this.find(filter);
      if (dev) return dev;
      await sleep(1000);
    }
    return null;
  }

  // serve read requests until the device asks for one of the finish addresses; stops early
  // when the port disappears (lost: true) instead of waiting out idleMs
  async serve(link, image, finishAddr, idleMs, onProgress) {
    let served = 0, last = Date.now();
    for (;;) {
      const pkt = await link.read(1000);
      if (!pkt) {
        if (link.lost) return { served, finished: false, lost: true };
        if (Date.now() - last > idleMs) return { served, finished: false };
        continue;
      }
      const r = parseRequest(pkt);
      if (!r) continue;
      last = Date.now();
      if (r.addr === 0xE0000000 || r.addr === 0xF0000000) {
        link.send(response(r.addr, [...new TextEncoder().encode("success"), 0]));
        if (r.addr === finishAddr) return { served, finished: true };
        continue;
      }
      if (r.len > MAXDATA || r.addr + r.len > image.length) throw fail("badreq", `bad request ${r.addr.toString(16)}+${r.len}`);
      await sleep(10);
      if (!link.send(response(r.addr, Array.from(image.subarray(r.addr, r.addr + r.len)), r.fl))) {
        return { served, finished: false, lost: true };
      }
      served++;
      if (onProgress) onProgress(served, r.addr);
    }
  }

  // full install: running firmware -> loader -> new firmware
  async install(image, product, onStep) {
    const step = onStep || (() => {});
    const dev = await this.find((id) => !IS_OTA(id));
    if (!dev) throw fail("notfound", "FM-1 not found (USB cable, and no other app using it?)", this.seen());
    const [model] = product.split("_");
    if (hw(dev.id.model) !== model) { await dev.link.close(); throw fail("model", `the device is ${dev.id.text}, the package is for ${product}`); }
    step("start", dev.id.text);
    dev.link.send(UPGRADE);
    await sleep(2000);
    const s1 = await this.serve(dev.link, image, 0xE0000000, 8000, (n) => step("verify", n));
    await dev.link.close();                         // before the FM-1 restarts as the loader
    if (!s1.finished) throw fail(s1.lost ? "lost" : "stopped", `the device ${s1.lost ? "was disconnected" : "stopped"} after ${s1.served} requests: nothing was written`);
    step("loader");
    await sleep(3000);
    const ota = await this.waitFor(IS_OTA, 30000);
    if (!ota) {
      // what answers instead, for the report: the FM-1 back in a firmware (the running one did not start the loader) or nothing
      const now = await this.find(() => true);
      if (now) await now.link.close();
      const why = `step 1: ${s1.served} reads; ${now ? `the FM-1 restarted as ${now.id.text}, not in update mode` : "no FM-1 answers"}`;
      throw fail("noloader", now
        ? `the update loader did not appear (${why})${this.seen()}. Hold OCT− while switching on to start it in update mode, then press Install again.`
        : `the update loader did not appear (${why})${this.seen()}. Replug the USB cable and press Install again: the device stays in update mode until it is finished.`, now ? now.id.text : "");
    }
    const s2 = await this.write(ota, image, step);
    if (!s2.finished) throw fail(s2.lost ? "lost" : "stopped", `the loader ${s2.lost ? "was disconnected" : "stopped"} after ${s2.served} requests. Replug and press Install again to resume.`);
    step("reboot");
    await sleep(3000);
    const back = await this.backAs(product, 40000);
    if (!back) throw fail("noreturn", "the device did not come back: power-cycle it");
    await back.link.close();
    if (back.id.text !== product) throw fail("mismatch", `installed, but the device reports ${back.id.text}`, back.id.text);
    step("done", back.id.text);
    return back.id.text;
  }

  // m-bootloader behind a device in update mode: its 0x12 answer (parseMboot), or null for any other loader (Felucca's,
  // M-VAVE's: they don't answer it). Asked only of a device that answered as an update loader (find(IS_OTA))
  async mboot(link) {
    link.drain();
    for (let t = 0; t < 3; t++) {
      if (!link.send(frame(0x12, []))) return null;
      const end = Date.now() + 700;
      while (Date.now() < end) {
        const p = await link.read(end - Date.now());
        if (!p) break;
        const m = unpack7(p.slice(1, -1));
        if (m[1] !== 0x59) continue;
        if (m[2] === 0x12) return parseMboot(m);
        if (m[2] === 0x00) return null;               // (refused: not m-bootloader)
      }
    }
    return null;
  }

  // the whole flash as stored (boot area and key area too), 512 bytes a read, through m-bootloader's 0x23: nothing is
  // written. The file is the visitor's (their downloads), M-Flasher writes it back
  async backup(link, capacity, onProgress) {
    const img = new Uint8Array(capacity);
    for (let a = 0, tries = 0; a < capacity;) {
      link.drain();
      if (!link.send(frame(0x23, [0, a & 0xFF, (a >> 8) & 0xFF, (a >> 16) & 0xFF, a >>> 24, 0x00, 0x02, 0]))) throw fail("lost", "the FM-1 was disconnected during the backup: nothing was written");
      let got = null;
      const end = Date.now() + 2000;
      while (!got && Date.now() < end) {
        const p = await link.read(end - Date.now());
        if (!p) break;
        const m = unpack7(p.slice(1, -1));
        if (m[1] === 0x59 && m[2] === 0x23 && le32(m, 7) === a && m.length >= 14 + 512) got = m.slice(14, 14 + 512);
      }
      if (!got) {
        if (link.lost) throw fail("lost", "the FM-1 was disconnected during the backup: nothing was written");
        if (++tries > 3) throw fail("backup", `the backup stopped at 0x${a.toString(16)}: nothing was written`);
        continue;
      }
      img.set(got, a); a += 512; tries = 0;
      if (onProgress && (a & 0x3FFF) === 0) onProgress(a, capacity);
    }
    return img;
  }

  // an .area (fm1area.js) through m-bootloader's MIDI MODE: the package is built for the chip key it tells, checked as
  // m-bootloader checks it, then read by it (once to check, nothing erased yet, then again to write). opts.backup:
  // called with the whole flash first. Resolves with the identity the FM-1 has once back ("" when none answers)
  async installArea(area, buildPackage, checkPackage, onStep, opts = {}) {
    const step = onStep || (() => {});
    const ota = await this.find(IS_OTA);
    if (!ota) throw fail("nomboot", "this firmware installs only through m-bootloader's MIDI MODE: hold PLAY while switching the FM-1 on, choose MIDI MODE, then Install again");
    const mb = await this.mboot(ota.link);
    if (!mb || mb.kind !== 1) {
      await ota.link.close();
      throw fail("nomboot", `the FM-1 is in update mode (${ota.id.text}), but not in m-bootloader's MIDI MODE: this firmware needs m-bootloader. Nothing was written`, ota.id.text);
    }
    if (hw(ota.id.model.replace(/^ota-/i, "")) !== "FM-1") {
      await ota.link.close();
      throw fail("model", `the device in update mode is ${ota.id.text}, the package is for the FM-1: nothing was written`, ota.id.text);
    }
    step("mboot", mb);
    if (opts.backup) {
      step("backup", 0);
      const img = await this.backup(ota.link, mb.capacity, (a, n) => step("backup", a / n));
      await opts.backup(img, mb);
    }
    const p = buildPackage(area, mb.key);
    const bad = checkPackage(p, mb.key);
    if (bad) { await ota.link.close(); throw fail("badpkg", `the package does not check out (${bad}): nothing was written`); }
    step("start", ota.id.text);
    const s = await this.write(ota, p.pkg, (k, n) => step(k, n, p.size));
    if (!s.finished) throw fail(s.lost ? "lost" : "stopped", `m-bootloader ${s.lost ? "was disconnected" : "stopped"} after ${s.served} requests. It keeps its MIDI MODE: press Install again.`);
    step("reboot");
    await sleep(3000);
    const back = await this.waitFor((id) => !IS_OTA(id), 30000);
    if (back) await back.link.close();
    step("done", back ? back.id.text : "");
    return back ? back.id.text : "";
  }

  // step 2 with the loader found by find()/waitFor()
  async write(ota, image, step) {
    ota.link.send(UPGRADE);
    await sleep(2000);
    const s2 = await this.serve(ota.link, image, 0xF0000000, 180000, (n) => step("write", n));
    await ota.link.close();
    return s2;
  }

  // resume: the device is already in update mode (loader) -> true when the write finished. Only SLOOP's
  // own loader is resumed, except for the return to the official firmware (opts.product: the official
  // package, its identity checked once the FM-1 is back, after Felucca 1.0): that one is the official
  // loader's own image, as M-UPGRADE would write it
  async resume(image, onStep, opts = {}) {
    const ota = await this.find(IS_OTA);
    if (!ota) return false;
    if (!OUR_LOADER(ota.id) && !opts.product) {
      await ota.link.close();
      throw fail("foreign", `the FM-1 is in the update mode of another firmware (${ota.id.text}): finish that update with its own updater`, ota.id.text);
    }
    // the loader's own device, as the package's (ota-FM-1 for an FM-1 package): another device in update mode on the same
    // USB (an SMK-37: an FM-1 image there erases its calibration) is never written, whatever the package
    const [model] = (opts.product || "FM-1_").split("_");
    if (hw(ota.id.model.replace(/^ota-/i, "")) !== model) {
      await ota.link.close();
      throw fail("model", `the device in update mode is ${ota.id.text}, the package is for ${opts.product || "the FM-1"}: nothing was written`, ota.id.text);
    }
    const step = onStep || (() => {});
    if (!(await this.write(ota, image, step)).finished) return false;
    if (opts.product) {
      step("reboot");
      await sleep(3000);
      const back = await this.backAs(opts.product, 40000);
      if (!back) throw fail("noreturn", "the FM-1 did not come back after the write: power-cycle it");
      await back.link.close();
      if (back.id.text !== opts.product) throw fail("mismatch", `written, but the FM-1 reports ${back.id.text}`, back.id.text);
      step("done", back.id.text);
    }
    return true;
  }
}
