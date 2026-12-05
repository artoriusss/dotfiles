// Copy mode on the live terminal: vi keys move a cursor through the screen and
// history, v/V select, y copies. Nothing is drawn over the terminal: the cursor
// is a one-cell selection (terminal.select with exact ends), text comes from
// terminalRows(). mods/nav holds the keyboard meanwhile and shows the mode.
//
//   h j k l / arrows   move            w b e  W B E   words
//   0 ^ $              in the row      gg G  <n>G     top, bottom, row n
//   H M L              in the view     { }            blank rows
//   ctrl-u ctrl-y      half a page     ctrl-b ctrl-f / pgup pgdn   a page
//   / ?  n N           search (smart case), again
//   v  V  o            select, select rows, other end
//   y / enter          copy and leave (no selection: the row)   Y  copy the row
//   esc                drop the selection, else leave           q  leave
//   counts work: 5j, 3w, 120G

import { run, panes, terminals, focused, terminalRows } from "herdr";

const CHUNK = 128; // terminalRows' limit
const blank = (ch) => ch === "" || ch === " " || ch === "\t";
// 0 space, 1 word, 2 punctuation; `big` (W B E): anything not a space is a word.
const cls = (ch, big) => (blank(ch) ? 0 : big || /[\p{L}\p{N}_]/u.test(ch) ? 1 : 2);

// Wide characters take two columns but one cell here (their spacer is left
// out), so a position is { row, i } with i an index into cells, each knowing its column.
function parse(raw) {
  const cells = [];
  let col = 0, len = 0;
  for (const c of raw.cells) {
    cells.push({ ch: c.text, col });
    if (!blank(c.text)) len = cells.length;
    col += c.wide ? 2 : 1;
  }
  if (!cells.length) cells.push({ ch: "", col: 0 });
  return { cells, len: Math.max(len, 1), empty: len === 0, wrapped: raw.wrapped };
}

function selectionOf(term) {
  const t = terminals().find((t) => t.address === term || t.id === term);
  if (t?.selection) return t.selection;
  const f = focused();
  return f?.terminal === term ? f.selection : null;
}

export class Copy {
  constructor(term, pane) {
    this.term = term;
    this.pane = pane; // where the keyboard goes back to
    this.ready = false;
    this.yanked = false; // nav leaves a moment later, so the copy sees the selection
    this.cur = { row: 0, i: 0 };
    this.anchor = null; // set while selecting
    this.line = false; // selecting whole rows
    this.want = 0; // the column up/down try to keep
    this.count = "";
    this.pending = "";
    this.typing = null; // the search being typed
    this.query = "";
    this.dir = 1;
    this.total = 0;
    this.cache = new Map(); // row -> parsed, for one key press
  }

  row(r) {
    if (this.cache.has(r)) return this.cache.get(r);
    const got = r >= 0 ? terminalRows(this.term, r, 1) : null;
    if (got) this.total = got.total;
    const out = got?.rows[0] ? parse(got.rows[0]) : null;
    this.cache.set(r, out);
    return out;
  }

  // Start where the program's cursor is: select there, read where that was.
  async start(cx) {
    run("terminal.select", { terminal: this.term });
    let sel = null;
    for (let n = 0; n < 20; n++) {
      await cx.sleep(25);
      const s = selectionOf(this.term);
      if (s && s.start.row === s.end.row && s.start.col === s.end.col) { sel = s; break; }
    }
    const probe = terminalRows(this.term, 0, 1);
    if (!probe || probe.total === 0) return false;
    this.total = probe.total;
    const row = sel ? Math.min(sel.end.row, this.total - 1) : this.lastRow();
    this.cur = { row, i: this.idxAt(row, sel ? sel.end.col : 0) };
    this.want = this.col(this.cur);
    this.ready = true;
    this.apply();
    return true;
  }

  col(p) { return this.row(p.row)?.cells[p.i]?.col ?? 0; }

  idxAt(row, col) {
    const r = this.row(row);
    if (!r) return 0;
    let i = 0;
    while (i + 1 < r.len && r.cells[i + 1].col <= col) i++;
    return i;
  }

  // The last row with text: below the prompt the screen is often empty.
  lastRow() {
    for (let r = this.total - 1, n = 0; r > 0 && n < 300; r--, n++) if (!this.row(r)?.empty) return r;
    return Math.max(this.total - 1, 0);
  }

  view() {
    const s = panes().find((p) => p.terminal === this.term && p.scroll)?.scroll;
    if (!s) return { top: 0, len: Math.max(this.total, 1) }; // alternate screen: all of it
    return { top: Math.max(0, s.total - s.from_bottom - s.len), len: Math.max(s.len, 1) };
  }

  apply() {
    const pos = (p) => ({ row: p.row, col: this.col(p) });
    run("terminal.select", { terminal: this.term, at: pos(this.anchor ?? this.cur), to: pos(this.cur),
      mode: this.line ? "line" : "cell" });
  }

  // One cell forward or back, across rows; brk: that crossed a real line end.
  step(p, d) {
    const r = this.row(p.row);
    if (!r) return null;
    if (d > 0) {
      if (p.i + 1 < r.len) return { p: { row: p.row, i: p.i + 1 }, brk: false };
      return this.row(p.row + 1) ? { p: { row: p.row + 1, i: 0 }, brk: !r.wrapped } : null;
    }
    if (p.i > 0) return { p: { row: p.row, i: p.i - 1 }, brk: false };
    const up = this.row(p.row - 1);
    return up ? { p: { row: p.row - 1, i: up.len - 1 }, brk: !up.wrapped } : null;
  }

  cls(p, big) { return cls(this.row(p.row)?.cells[p.i]?.ch ?? "", big); }

  word(p, big) { // w
    const c0 = this.cls(p, big);
    let n;
    if (c0 !== 0) for (;;) {
      if (!(n = this.step(p, 1))) return p;
      p = n.p;
      if (n.brk || this.cls(p, big) !== c0) break;
    }
    while (this.cls(p, big) === 0) {
      if (!(n = this.step(p, 1))) break;
      p = n.p;
    }
    return p;
  }

  // e (d = 1) and b (d = -1): to the far end of the next run of one class.
  wordEnd(p, big, d) {
    let n = this.step(p, d);
    if (!n) return p;
    p = n.p;
    while (this.cls(p, big) === 0) {
      if (!(n = this.step(p, d))) return p;
      p = n.p;
    }
    const c0 = this.cls(p, big);
    for (;;) {
      n = this.step(p, d);
      if (!n || n.brk || this.cls(n.p, big) !== c0) return p;
      p = n.p;
    }
  }

  toRow(row) {
    row = Math.max(0, Math.min(row, this.total - 1));
    this.cur = { row, i: this.idxAt(row, this.want) };
  }

  to(p) {
    this.cur = p;
    this.want = this.col(p);
  }

  // The next (d = 1) or previous match of the query, wrapping around.
  find(d) {
    if (!this.query) return;
    const fold = this.query === this.query.toLowerCase();
    const q = this.query;
    const total = this.total;
    let rows = new Map(), p = this.cur;
    const text = (r) => {
      if (!rows.has(r)) {
        const from = d > 0 ? r : Math.max(0, r - CHUNK + 1);
        const got = terminalRows(this.term, from, CHUNK);
        rows = new Map();
        (got?.rows ?? []).forEach((raw, k) => rows.set(from + k, raw));
      }
      return rows.get(r)?.cells.map((c) => c.text || " ") ?? [];
    };
    for (let n = 0; n <= total; n++) {
      const r = ((p.row + d * n) % total + total) % total;
      const parts = text(r);
      const s = fold ? parts.join("").toLowerCase() : parts.join("");
      const offs = []; // string offset of each cell
      let o = 0;
      for (const part of parts) { offs.push(o); o += part.length; }
      const cell = (at) => { let i = 0; while (i + 1 < offs.length && offs[i + 1] <= at) i++; return i; };
      let hit = -1;
      if (d > 0) {
        hit = s.indexOf(q, n === 0 ? offs[p.i] + 1 : 0);
        if (n === total && hit > offs[p.i]) hit = -1;
      } else {
        const before = n === 0 ? offs[p.i] - 1 : s.length;
        hit = before < 0 ? -1 : s.lastIndexOf(q, before);
        if (n === total && hit < offs[p.i]) hit = -1;
      }
      if (hit >= 0) {
        this.cache.clear();
        return this.to({ row: r, i: cell(hit) });
      }
    }
  }

  typeKey(k) {
    if (k === "enter") {
      if (this.typing) this.query = this.typing;
      this.typing = null;
      this.find(this.dir);
      this.apply();
    } else if (k === "escape" || k === "ctrl-c") this.typing = null;
    else if (k === "backspace") this.typing = this.typing.slice(0, -1);
    else if (k === "ctrl-u") this.typing = "";
    else if ([...k].length === 1) this.typing += k;
  }

  // k: the character typed, or a key's name ("escape", "ctrl-u", "up").
  // Returns "quit" to leave; sets `yanked` when the selection should be copied.
  key(k) {
    this.cache.clear();
    if (this.typing !== null) return void this.typeKey(k);
    if (/^[1-9]$/.test(k) || (k === "0" && this.count)) return void (this.count += k);
    const had = this.count !== "";
    const n = Math.max(1, Math.min(parseInt(this.count || "1", 10), 1000000));
    this.count = "";
    const cur = this.cur;
    const r = this.row(cur.row);
    if (!r) return "quit"; // the terminal's view is gone
    const g = this.pending === "g";
    this.pending = "";
    if (g) {
      if (k === "g") this.toRow(had ? n - 1 : 0);
      return void this.apply();
    }
    const times = (f) => { let p = cur; for (let j = 0; j < n; j++) p = f(p); this.to(p); };
    const v = this.view();
    switch (k) {
      case "h": case "left": case "backspace": this.to({ row: cur.row, i: Math.max(0, cur.i - n) }); break;
      case "l": case "right": case " ": this.to({ row: cur.row, i: Math.min(r.len - 1, cur.i + n) }); break;
      case "j": case "down": case "ctrl-n": this.toRow(cur.row + n); break;
      case "k": case "up": case "ctrl-p": this.toRow(cur.row - n); break;
      case "0": case "home": this.to({ row: cur.row, i: 0 }); break;
      case "^": { let i = 0; while (i < r.len - 1 && blank(r.cells[i].ch)) i++; this.to({ row: cur.row, i }); break; }
      case "$": case "end": this.cur = { row: cur.row, i: r.len - 1 }; this.want = Infinity; break;
      case "w": times((p) => this.word(p, false)); break;
      case "W": times((p) => this.word(p, true)); break;
      case "e": times((p) => this.wordEnd(p, false, 1)); break;
      case "E": times((p) => this.wordEnd(p, true, 1)); break;
      case "b": times((p) => this.wordEnd(p, false, -1)); break;
      case "B": times((p) => this.wordEnd(p, true, -1)); break;
      case "g": this.pending = "g"; if (had) this.count = String(n); return;
      case "G": this.toRow(had ? n - 1 : this.lastRow()); break;
      case "H": this.toRow(v.top); break;
      case "M": this.toRow(v.top + Math.floor(v.len / 2)); break;
      case "L": this.toRow(v.top + v.len - 1); break;
      case "ctrl-u": this.toRow(cur.row - n * Math.max(1, Math.floor(v.len / 2))); break;
      case "ctrl-y": this.toRow(cur.row + n * Math.max(1, Math.floor(v.len / 2))); break;
      case "ctrl-b": case "pageup": this.toRow(cur.row - n * v.len); break;
      case "ctrl-f": case "pagedown": this.toRow(cur.row + n * v.len); break;
      case "{": case "}": {
        const d = k === "}" ? 1 : -1;
        let row = cur.row;
        for (let j = 0; j < n; j++) {
          do row += d; while (row > 0 && row < this.total - 1 && !this.row(row)?.empty);
        }
        this.toRow(row);
        break;
      }
      case "v": case "V": {
        const line = k === "V";
        if (this.anchor && this.line === line) this.anchor = null, this.line = false;
        else this.anchor ??= cur, this.line = line;
        break;
      }
      case "o": if (this.anchor) { const a = this.anchor; this.anchor = cur; this.to(a); } break;
      case "/": case "?": this.dir = k === "/" ? 1 : -1; this.typing = ""; return;
      case "n": for (let j = 0; j < n; j++) this.find(this.dir); break;
      case "N": for (let j = 0; j < n; j++) this.find(-this.dir); break;
      case "Y": this.anchor = cur; this.line = true; this.yanked = true; break;
      case "y": case "enter":
        if (!this.anchor) this.anchor = cur, this.line = true;
        this.yanked = true;
        break;
      case "escape":
        if (!this.anchor) return "quit";
        this.anchor = null; this.line = false;
        break;
      case "q": case "ctrl-c": return "quit";
      default: return;
    }
    this.apply();
  }

  // Copies what is selected; the keyboard has to be on the terminal for that.
  copy() {
    this.focus();
    run("terminal.copy");
  }

  focus() {
    run("pane.focus", this.pane ? { pane: this.pane } : { terminal: this.term });
  }

  // Back to the live screen. `refocus` false: the keyboard already went elsewhere.
  leave(refocus) {
    run("terminal.clear_selection", { terminal: this.term });
    run("terminal.scroll", { terminal: this.term, to: "bottom" });
    if (refocus) this.focus();
  }

  label() { return this.typing !== null ? "SEARCH" : !this.anchor ? "COPY" : this.line ? "V-LINE" : "VISUAL"; }

  info() {
    if (this.typing !== null) return `${this.dir > 0 ? "/" : "?"}${this.typing}▏`;
    const where = `${this.cur.row + 1}/${this.total}`;
    const pre = this.count + this.pending;
    return pre ? `${where}  ${pre}` : where;
  }
}
