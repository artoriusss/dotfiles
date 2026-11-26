// Space navigation, the Herdr App port of the TUI's workspace-history plugin.
//
//   nav.last              previous real space (MRU across all machines; _* skipped)
//   nav.toggle-fs         _fs       (yazi)  on the current space's machine
//   nav.toggle-services   _services (shell) on the current space's machine
//   nav.toggle-monitor    _monitor  (htop)  on the current space's machine
//   nav.scrollback        the focused terminal's screen + history in nvim (copy mode)
//
// A toggle goes to that machine's technical space, making it if missing;
// pressed inside it, it goes back to the last real space.
//
// Keys reach shown copies only, so this lives in a small status-bar block of
// the `mine` layout, where it also shows where alt+l will go.

import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, run, theme, nextCommand, focused, hc, openOverlay, notify } from "herdr";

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

const isTech = (s) => s.named && s.name.startsWith("_");

// One color per machine, so you always see where you are. Same rule in mods/zox.
// null = this computer. Unlisted machines get a stable color from their name.
const MACHINE_COLORS = { "": "#b4eb34", "11.2.2.228": "#ff8c3b" };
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
        this.command(c);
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

  // The most recent real space that isn't the one shown.
  lastReal() {
    const { all, act } = this.track();
    const byId = new Map(all.map((s) => [s.id, s]));
    return this.hist.map((id) => byId.get(id)).find((s) => s && !isTech(s) && s.id !== act?.id) ?? null;
  }

  goBack() {
    const s = this.lastReal();
    if (s) run("space.select", { id: s.id });
  }

  command(c) {
    if (c === "last") return this.goBack();
    if (c === "scrollback") return void scrollback();
    const tech = TECH[c];
    if (!tech) return;
    const { all, act } = this.track();
    if (act && isTech(act) && act.name === tech.name) return this.goBack();
    const machine = act?.machine ?? null;
    const there = all.find((s) => isTech(s) && s.name === tech.name && (s.machine ?? null) === machine);
    if (there) run("space.select", { id: there.id });
    else run("space.new", { name: tech.name, machine: machine ?? "", ...(tech.argv ? { argv: tech.argv } : {}), focus: true });
  }

  render() {
    const t = theme();
    const s = this.lastReal();
    const act = spaces().find((x) => x.active);
    const m = act?.machine ?? null;
    const mc = machineColor(m);
    const remote = m !== null;
    return h_flex()
      .id("nav")
      .size_full()
      // Remote: the block is tinted and topped with that machine's color.
      .bg(remote ? `${mc}33` : t.chrome)
      .border_t(remote ? 2 : 1)
      .border_color(remote ? mc : t.border)
      .px(10)
      .gap(6)
      .items_center()
      .text_size(11.5)
      .text_color(t.dim)
      .child(h_flex().flex_none().h(18).px(7).rounded(5).items_center()
        .bg(remote ? mc : "#00000000")
        .when(!remote, (el) => el.border_1().border_color(mc))
        .text_color(remote ? t.background : mc).font_bold()
        .child(remote ? m : "local"))
      .child(div().flex_1())
      .when(s !== null, (el) =>
        el.child(h_flex().gap(6).items_center().min_w(0)
          .cursor_pointer()
          .hover((st) => st.text_color(t.foreground))
          .on_click(() => this.goBack())
          .child(div().flex_none().child("alt+l"))
          .child(div().text_color(s.machine ? machineColor(s.machine) : t.muted).truncate()
            .child(s.machine ? `${s.name} · ${s.machine}` : s.name))));
  }
}
