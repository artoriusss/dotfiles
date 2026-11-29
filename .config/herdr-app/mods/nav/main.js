// Space navigation, the Herdr App port of the TUI's workspace-history plugin.
//
//   nav.last              previous real space on this machine (MRU; _* skipped; nav.other crosses)
//   nav.other             most recent space (tech included) on another machine (press again to come back)
//   nav.toggle-fs         _fs       (yazi)  on the current space's machine
//   nav.toggle-services   _services (shell) on the current space's machine
//   nav.toggle-monitor    _monitor  (htop)  on the current space's machine
//   nav.scrollback        the focused terminal's screen + history in nvim (copy mode)
//   nav.zox-return        (sent by mods/zox on ctrl+d) reopen zox once the space it closed is gone
//
// A toggle goes to that machine's technical space, making it if missing;
// pressed inside it, it goes back to the last real space.
// After a reboot (or core crash/logout) the core gives every kept terminal a
// plain shell and never reruns its command, so on the way in a toggle swaps
// recovered shells in the space's first tab for a fresh yazi/htop. A shell
// left by quitting the program yourself is not recovered and stays.
//
// Keys reach shown copies only, so this is the status bar of the `mine` layout
// (replacing the shipped workspace-status): the shown space's machine, branch
// and agents on the left, where alt+l goes on the right. No key hints.

import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, panes, machines, agents, exec, run, theme, nextCommand, focused, hc, openOverlay, notify, shared, setShared } from "herdr";

const TECH = {
  "toggle-fs": { name: "_fs", argv: ["yazi"] },
  "toggle-services": { name: "_services" },
  "toggle-monitor": { name: "_monitor", argv: ["htop"] },
};
// Copy mode: dump a terminal's text into nvim in a dialog. The dialog closes
// itself when nvim quits (the terminal is --rm). Remote terminals are read
// from here, so nvim and its clipboard are local.
const SCROLLBACK_LINES = 10000;
const SCROLLBACK_SH = `
export PATH="$HOME/.local/bin:$PATH"
f=$(mktemp --suffix=.scrollback)
trap 'rm -f "$f"' EXIT
hc read "$1" --lines ${SCROLLBACK_LINES} | sed '/^\\[hc\\] incomplete:/d' | awk '{l[NR]=$0} NF{last=NR} END{for(i=1;i<=last;i++)print l[i]}' > "$f"
nvim -R + "$f"
`;

async function scrollback() {
  const term = focused()?.terminal;
  if (!term) return notify({ title: "Copy mode", body: "No terminal focused", level: "warning" });
  const r = await hc(["run", "--json", "--bg", "--rm", "--no-parent", "--no-notify",
    "--", "sh", "-c", SCROLLBACK_SH, "sh", term]);
  if (r.code !== 0) return notify({ title: "Copy mode", body: r.stderr.trim() || "hc run failed", level: "error" });
  const { address } = JSON.parse(r.stdout);
  openOverlay({ kind: "dialog", modal: true, width: 0.9, height: 0.9,
    layout: { type: "column", children: [{ type: "block", content: { terminal: address } }] } });
}

// zox closes itself before space.close (the app's confirm dialog takes the
// keyboard), so it can't wait for the answer; this mod outlives it. Gone =
// confirmed: reopen zox where it was. Still there after a while = cancelled.
async function zoxReturn(cx) {
  const req = shared("zox.return");
  if (!req?.space) return;
  for (let i = 0; i < 1200; i++) { // 2 min
    await cx.sleep(100);
    const now = shared("zox.return");
    if (now?.at_ms !== req.at_ms) return; // superseded or reopened
    if (!spaces().some((s) => s.id === req.space)) {
      setShared("zox.return", { ...req, reopen: true });
      return void run("mod.open", { name: "zox" });
    }
  }
  setShared("zox.return", null);
}

const isTech = (s) => s.named && s.name.startsWith("_");

// A terminal is recovered when its process started after the terminal was
// made: the core replaced the lost program with a shell. Both times come from
// the terminal's own machine, so clock skew doesn't matter.
async function recovered(terminal, machine) {
  const r = await hc(["get", terminal, "--json"]);
  if (r.code !== 0) return false;
  const t = JSON.parse(r.stdout);
  if (!t.pid || !t.created_ms || t.state !== "live") return false;
  const e = await exec("sh", ["-c", 'echo "$(date +%s) $(ps -o etimes= -p "$1")"', "sh", String(t.pid)],
    { on: machine, timeout: 5000 });
  const [now, age] = e.stdout.trim().split(/\s+/).map(Number);
  if (!Number.isFinite(now) || !Number.isFinite(age)) return false;
  return (now - age) * 1000 > t.created_ms + 10000;
}

// pane.split runs argv bare, without the PATH your shell rc sets up (yazi is
// in linuxbrew on aistation0), so wrap it like space.new does: the machine's
// interactive shell runs it and stays open after it exits.
async function inShell(argv, machine) {
  const r = await exec("sh", ["-c", 'printf %s "$SHELL"'], { on: machine, timeout: 5000 });
  const sh = r.stdout.trim() || "/bin/sh";
  return [sh, "-ic", '"$@"; exec "$0" -i', sh, ...argv];
}

// run() doesn't wait, so the old pane closes only once its replacement is
// there; closing first would end the tab (and the space) with it.
async function heal(space, argv, cx) {
  const first = space.tabs[0]?.id;
  const lost = panes().filter((p) => p.tab === first && p.terminal && p.program?.shell);
  let wrapped = null;
  for (const p of lost) {
    try {
      if (!(await recovered(p.terminal, space.machine ?? null))) continue;
      wrapped ??= await inShell(argv, space.machine ?? null);
      const before = new Set(panes().filter((q) => q.tab === p.tab).map((q) => q.pane));
      run("pane.split", { pane: p.pane, direction: "right", argv: wrapped });
      let fresh = null;
      for (let i = 0; i < 50 && !fresh; i++) {
        await cx.sleep(100);
        fresh = panes().find((q) => q.tab === p.tab && !before.has(q.pane));
      }
      if (fresh) run("pane.close", { pane: p.pane });
    } catch (e) {
      notify({ title: "Restore " + space.name, body: String(e), level: "warning" });
    }
  }
}

// One color per machine, so you always see where you are. Same rule in mods/zox.
// null = this computer. Unlisted machines get a stable color from their name.
const MACHINE_COLORS = { "": "#b4eb34", "aistation0": "#ff8c3b" };
const SPARE = ["#3bc8ff", "#ff5fd2", "#ffd23b", "#ff5f5f", "#9d7bff"];
function machineColor(m) {
  const k = m ?? "";
  if (MACHINE_COLORS[k]) return MACHINE_COLORS[k];
  let h = 0;
  for (const ch of k) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return SPARE[h % SPARE.length];
}

export default class Nav extends View {
  init(_props, cx) {
    this.hist = []; // space ids, most recently shown first
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        this.command(c, cx);
        cx.notify();
      }
    });
  }

  track() {
    const all = spaces();
    const live = new Set(all.map((s) => s.id));
    const act = all.find((s) => s.active);
    this.hist = this.hist.filter((id) => live.has(id));
    if (act && this.hist[0] !== act.id) {
      this.hist = [act.id, ...this.hist.filter((id) => id !== act.id)].slice(0, 50);
    }
    return { all, act };
  }

  // The most recent real space on the shown space's machine, other than the shown one.
  lastReal() {
    const { all, act } = this.track();
    const here = act?.machine ?? null;
    const byId = new Map(all.map((s) => [s.id, s]));
    return this.hist.map((id) => byId.get(id))
      .find((s) => s && !isTech(s) && s.id !== act?.id && (s.machine ?? null) === here) ?? null;
  }

  goBack() {
    const s = this.lastReal();
    if (s) run("space.select", { id: s.id });
  }

  // Most recent space (tech spaces included) on a machine other than the shown
  // one; with no history there yet, the first real space on a reachable other machine.
  goOther() {
    const { all, act } = this.track();
    const here = act?.machine ?? null;
    const up = new Set(machines().filter((m) => m.layout !== "unavailable").map((m) => m.name ?? null));
    const ok = (s) => s && (s.machine ?? null) !== here && up.has(s.machine ?? null);
    const byId = new Map(all.map((s) => [s.id, s]));
    const s = this.hist.map((id) => byId.get(id)).find(ok) ?? all.find((s) => ok(s) && !isTech(s));
    if (s) run("space.select", { id: s.id });
    else notify({ title: "Other machine", body: "No space on another reachable machine", level: "info" });
  }

  command(c, cx) {
    if (c === "last") return this.goBack();
    if (c === "other") return this.goOther();
    if (c === "scrollback") return void scrollback();
    if (c === "zox-return") return void cx.spawn((cx) => zoxReturn(cx));
    const tech = TECH[c];
    if (!tech) return;
    const { all, act } = this.track();
    if (act && isTech(act) && act.name === tech.name) return this.goBack();
    const machine = act?.machine ?? null;
    const there = all.find((s) => isTech(s) && s.name === tech.name && (s.machine ?? null) === machine);
    if (there) {
      run("space.select", { id: there.id });
      if (tech.argv) cx.spawn((cx) => heal(there, tech.argv, cx));
    }
    else run("space.new", { name: tech.name, machine: machine ?? "", ...(tech.argv ? { argv: tech.argv } : {}), focus: true });
  }

  render() {
    const t = theme();
    const back = this.lastReal();
    const act = spaces().find((x) => x.active);
    const m = act?.machine ?? null;
    const list = agents();
    const needs = list.filter((a) => a.status === "blocked").length;
    // One label style for every machine, local included.
    const pill = (machine, small) => h_flex().flex_none().items_center().rounded(5).font_bold()
      .h(small ? 16 : 19).px(small ? 5 : 8).text_size(small ? 10.5 : 11.5)
      .bg(machineColor(machine)).text_color(t.background)
      .child(machine ?? "local");
    const item = (icon, text) => h_flex().gap(6).items_center()
      .child(svg(`mods/workspace-chrome/${icon}.svg`).size(13)).child(text);
    return h_flex()
      .id("nav")
      .size_full()
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .px(12)
      .gap(14)
      .items_center()
      .text_size(11.8)
      .text_color(t.muted)
      .child(pill(m, false))
      .when(Boolean(act?.branch), (el) => el.child(item("branch", act.branch)))
      .child(h_flex().gap(6).items_center()
        .child(div().size(6).rounded(3).bg(t.dim))
        .child(`${list.length} ${list.length === 1 ? "agent" : "agents"}`)
        .when(needs > 0, (el) => el.child(div().text_color(t.blocked).child(`· ${needs} ${needs === 1 ? "needs" : "need"} you`))))
      .child(div().flex_1())
      .when(back !== null, (el) =>
        el.child(h_flex().id("nav-back").gap(6).items_center().min_w(0)
          .cursor_pointer()
          .hover((st) => st.text_color(t.foreground))
          .on_click(() => this.goBack())
          .child(div().flex_none().text_color(t.dim).child("↩"))
          .child(div().truncate().child(back.name))));
  }
}
