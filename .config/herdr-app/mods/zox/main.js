// Zoxide space launcher: the Herdr App port of ~/.local/bin/herdr-pick-workspace.
// Opens on "All": every machine's open spaces, then the zoxide directories with no
// space yet, the current machine first, each row tagged with its machine.
// A machine page narrows the list to that machine.
//
//   [ / ]       previous / next page: All, then each machine (or click its tab)
//   ↑ ↓ / Tab   move
//   Enter       go to the space, or make a space in that directory there
//   ctrl+d      close the space (the app asks first, then this comes back) / drop the dir from zoxide
//   Esc         leave

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { spaces, panes, machines, run, exec, theme, props, closeOverlay, shared, setShared } from "herdr";

const ROW = 32;
const MAX_ROWS = 12;
const NO_ZOXIDE = "__herdr_no_zoxide__";
// $HOME first, then the list; one round trip per machine.
// Non-login sh on a remote often lacks per-user bin dirs, where zoxide usually lives.
const PATHS = 'PATH="$HOME/.local/bin:$HOME/.cargo/bin:$HOME/bin:/home/linuxbrew/.linuxbrew/bin:/opt/homebrew/bin:$PATH"; ';
const PROBE = PATHS + `printf '%s\\n' "$HOME"; if command -v zoxide >/dev/null 2>&1; then zoxide query --list; else echo ${NO_ZOXIDE}; fi`;

// Same per-machine colors as mods/nav.
const MACHINE_COLORS = { "": "#b4eb34", "aistation0": "#ff8c3b" };
const SPARE = ["#3bc8ff", "#ff5fd2", "#ffd23b", "#ff5f5f", "#9d7bff"];
function machineColor(k) {
  if (MACHINE_COLORS[k]) return MACHINE_COLORS[k];
  let h = 0;
  for (const ch of k) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return SPARE[h % SPARE.length];
}

const keyOf = (m) => m ?? ""; // "" = this computer, as space.new {machine} takes it
const ALL = "*"; // page key for every machine at once
const labelOf = (k) => (k === ALL ? "All" : k ? k : "This computer");
const norm = (p) => (p || "/").replace(/(.)\/+$/, "$1");
// Handed to mods/nav across a space close: which space, and the page to come back to.
const RETURN = "zox.return";
const tilde = (p, home) => (!home ? p : p === home ? "~" : p.startsWith(home + "/") ? "~" + p.slice(home.length) : p);

export default class Zox extends View {
  init(_props, cx) {
    // Back from a ctrl+d close (mods/nav reopened us): same page, filter and row.
    const back = shared(RETURN);
    const resume = back && back.reopen ? back : null;
    if (back) setShared(RETURN, null);
    this.filter = resume?.filter ?? "";
    this.at = resume?.at ?? 0;
    this.data = {}; // machine key -> { state: "loading" | "ok" | "none" | "error", home, dirs }
    const active = spaces().find((s) => s.active);
    this.here = keyOf(active?.machine);
    this.machine = resume?.machine ?? ALL; // the page shown: ALL or a machine key
    this.input = InputState.new({ placeholder: "Space or directory…", value: this.filter });
    this.input.on("change", (_e, cx) => {
      this.filter = this.input.value();
      this.at = 0;
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.go(this.rows(this.machine)[this.at], cx));
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
    this.handle = cx.focus_handle();
    for (const k of this.machineKeys()) this.load(k, cx);
  }

  machineKeys() {
    const keys = [""];
    for (const m of machines()) if (m.name && !keys.includes(m.name)) keys.push(m.name);
    for (const s of spaces()) if (s.machine && !keys.includes(s.machine)) keys.push(s.machine);
    return keys;
  }

  load(k, cx) {
    this.data[k] = { state: "loading", home: null, dirs: [] };
    cx.spawn(async (cx) => {
      try {
        const r = await exec("sh", ["-c", PROBE], { on: k || null, timeout: 15000 });
        const [home, ...rest] = r.stdout.split("\n").filter(Boolean);
        if (r.code !== 0) this.data[k] = { state: "error", home, dirs: [], why: r.stderr.trim().split("\n").pop() };
        else if (rest[0] === NO_ZOXIDE) this.data[k] = { state: "none", home, dirs: [] };
        else this.data[k] = { state: "ok", home, dirs: rest };
      } catch (e) {
        this.data[k] = { state: "error", home: null, dirs: [], why: String(e) };
      }
      cx.notify();
    });
  }

  close() {
    closeOverlay(props().overlay);
  }

  // ALL: spaces before directories, this machine before the others.
  rows(k) {
    if (k !== ALL) return this.rowsOn(k);
    const keys = this.machineKeys().sort((a, b) => (b === this.here) - (a === this.here));
    const per = keys.map((m) => this.rowsOn(m));
    return [...per.flatMap((r) => r.filter((x) => x.kind === "space")), ...per.flatMap((r) => r.filter((x) => x.kind === "dir"))];
  }

  rowsOn(k) {
    const terms = this.filter.toLowerCase().split(/\s+/).filter(Boolean);
    const hit = (s) => terms.every((t) => s.toLowerCase().includes(t));
    const d = this.data[k] ?? { dirs: [], home: null };
    // Technical _* spaces (alt+f/d/m) stay out, as in the TUI picker.
    const mine = spaces().filter((s) => keyOf(s.machine) === k && !(s.named && s.name.startsWith("_")));
    // A space is where its terminals are now, not where it was made.
    const cwds = new Map(panes().filter((p) => p.cwd).map((p) => [p.tab, norm(p.cwd)]));
    const where = (s) => s.tabs.map((tb) => cwds.get(tb.id)).filter(Boolean);
    const taken = new Set(mine.flatMap(where));
    const out = [];
    for (const s of mine) {
      const label = tilde(where(s)[0] ?? norm(s.folder), d.home);
      if (hit(`${s.name} ${label}`)) out.push({ kind: "space", s, label, k });
    }
    for (const dir of d.dirs) {
      if (taken.has(norm(dir))) continue;
      const label = tilde(dir, d.home);
      if (hit(label)) out.push({ kind: "dir", dir, label, k });
    }
    return out;
  }

  switchMachine(by) {
    const keys = [ALL, ...this.machineKeys()];
    const i = Math.max(0, keys.indexOf(this.machine));
    this.machine = keys[(i + by + keys.length) % keys.length];
    this.at = 0;
  }

  go(r) {
    if (!r) return;
    this.close();
    if (r.kind === "space") run("space.select", { id: r.s.id });
    else run("space.new", { folder: r.dir, machine: r.k, focus: true });
  }

  forget(r, cx) {
    if (!r) return;
    if (r.kind === "space") {
      // Leave first: the app's "close this space?" dialog would take the
      // keyboard from under this popup and leave it dead (the shipped menu
      // does the same). mods/nav reopens this once the space is gone.
      setShared(RETURN, { space: r.s.id, machine: this.machine, filter: this.filter, at: this.at, at_ms: Date.now() });
      this.close();
      run("space.close", { id: r.s.id });
      run("nav.zox-return");
      return;
    }
    const k = r.k;
    cx.spawn(async (cx) => {
      await exec("sh", ["-c", PATHS + 'zoxide remove -- "$1"', "sh", r.dir], { on: k || null });
      const d = this.data[k];
      if (d) d.dirs = d.dirs.filter((x) => x !== r.dir);
      cx.notify();
    });
  }

  render() {
    const t = theme();
    const keys = this.machineKeys();
    if (this.machine !== ALL && !keys.includes(this.machine)) this.machine = ALL;
    const all = this.machine === ALL;
    const rows = this.rows(this.machine);
    const d = all ? null : this.data[this.machine];
    const loadingAny = keys.some((k) => this.data[k]?.state === "loading");
    const unreachable = keys.filter((k) => this.data[k]?.state === "error");
    this.at = Math.max(0, Math.min(this.at, rows.length - 1));
    const start = Math.max(0, Math.min(this.at - Math.floor(MAX_ROWS / 2), rows.length - MAX_ROWS));
    const shown = rows.slice(start, start + MAX_ROWS);

    const tab = (k) => {
      const on = k === this.machine;
      const n = this.rows(k).length;
      const loading = k === ALL ? loadingAny : this.data[k]?.state === "loading";
      const mc = k === ALL ? t.foreground : machineColor(k);
      return h_flex()
        .id(`zx-m-${k || "here"}`)
        .px(10)
        .h(26)
        .gap(6)
        .items_center()
        .rounded(6)
        .cursor_pointer()
        .text_size(12)
        .border_1()
        .border_color(mc)
        .when(on, (el) => el.bg(mc).text_color(t.background).font_semibold())
        .when(!on, (el) => el.text_color(mc).hover((s) => s.bg(t.hover)))
        .on_click((_e, cx) => {
          this.machine = k;
          this.at = 0;
          this.input.focus();
          cx.notify();
        })
        .child(labelOf(k))
        .child(div().text_size(10.5).text_color(on ? t.background : t.dim).child(loading ? "…" : String(n)));
    };

    // On All, rows name their machine with the same pill as the status bar (mods/nav).
    const tag = (r) => all
      ? h_flex().flex_none().h(16).px(5).rounded(5).items_center().text_size(10.5).font_bold()
        .bg(machineColor(r.k)).text_color(t.background).child(r.k || "local")
      : null;
    const row = (r, i) => {
      const on = start + i === this.at;
      const base = h_flex()
        .id(`zx-${start + i}`)
        .mx(4)
        .px(10)
        .h(ROW)
        .flex_none()
        .rounded(7)
        .gap(10)
        .items_center()
        .cursor_pointer()
        .when(on, (el) => el.bg(t.hover))
        .hover((s) => s.bg(t.hover))
        .on_click(() => this.go(r));
      if (r.kind === "space") {
        const n = r.s.tabs.length;
        return base
          .child(h_flex().size(18).flex_none().rounded(5).bg(machineColor(r.k)).items_center().justify_center()
            .text_size(10.5).font_bold().text_color(t.background).child([...r.s.name][0]?.toUpperCase() ?? "?"))
          .child(div().flex_1().truncate().text_color(t.foreground).when(r.s.active, (el) => el.font_semibold()).child(r.s.name))
          .child(div().text_size(11).text_color(t.dim).truncate().child(`${r.label} · ${n} tab${n === 1 ? "" : "s"}`))
          .when(tag(r) !== null, (el) => el.child(tag(r)));
      }
      return base
        .child(svg("mods/files/folder.svg").size(16).flex_none().text_color(all ? machineColor(r.k) : t.dim))
        .child(div().flex_1().truncate().text_color(t.muted).child(r.label))
        .when(tag(r) !== null, (el) => el.child(tag(r)));
    };

    const note = all
      ? (rows.length === 0 ? (loadingAny ? "Asking machines for their zoxide lists…" : "No match")
        : unreachable.length ? `Couldn't reach ${unreachable.map(labelOf).join(", ")}` : null)
      : d?.state === "loading" ? "Asking this machine for its zoxide list…"
      : d?.state === "none" ? "zoxide isn't installed on this machine"
      : d?.state === "error" ? `Couldn't reach this machine${d.why ? `: ${d.why}` : ""}`
      : rows.length === 0 ? "No match"
      : null;

    return v_flex()
      .id("zox")
      .track_focus(this.handle)
      .w_full()
      .min_h(0)
      .p(18)
      .gap(10)
      .bg(t.popover)
      .text_size(13)
      .on_key_down((e, cx) => {
        const k = e.keystroke;
        const n = Math.max(rows.length, 1);
        if (k === "escape") return this.close();
        if (k === "down" || k === "tab") this.at = (this.at + 1) % n;
        else if (k === "up" || k === "shift-tab") this.at = (this.at + n - 1) % n;
        else if (k === "]") this.switchMachine(1);
        else if (k === "[") this.switchMachine(-1);
        else if (k === "ctrl-d") this.forget(rows[this.at], cx);
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(h_flex().items_center()
        .child(div().flex_1().text_size(15).font_semibold().text_color(t.foreground).child("Spaces & directories"))
        .child(div().text_size(11).text_color(t.dim).child("[ ] page · ⏎ open · ctrl+d forget · esc")))
      .when(keys.length > 1, (el) => el.child(h_flex().gap(4).flex_wrap().children([ALL, ...keys].map(tab))))
      .child(
        h_flex().h(36).flex_none().px(10).gap(8).items_center().rounded(9).border_1().border_color(all ? t.input : machineColor(this.machine)).bg(t.background)
          .child(svg("mods/workspace-chrome/search.svg").size(15).text_color(t.dim))
          .child(Input.new(this.input).flex_1().h_full().text_size(12.8).text_color(t.foreground)),
      )
      .child(
        v_flex().id("zx-list").flex_none().mb(6)
          .children(shown.map(row))
          .when(note !== null, (el) => el.child(div().px(14).py(8).text_color(t.dim).child(note))),
      );
  }
}
