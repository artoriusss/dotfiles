// One strip of the frame around the terminals in the `mine` layout, painted in
// the shown space's machine color (four copies: top, bottom, left, right).
// Layout borders are fixed colors, and layout.set would rewrite the stowed
// mine.json on every switch, so the frame is made of blocks instead.

import { View, div } from "gpui-kit";
import { spaces } from "herdr";

// Same per-machine colors as mods/nav and mods/zox. null = this computer.
const MACHINE_COLORS = { "": "#b4eb34", "11.2.2.228": "#ff8c3b" };
const SPARE = ["#3bc8ff", "#ff5fd2", "#ffd23b", "#ff5f5f", "#9d7bff"];
function machineColor(m) {
  const k = m ?? "";
  if (MACHINE_COLORS[k]) return MACHINE_COLORS[k];
  let h = 0;
  for (const ch of k) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return SPARE[h % SPARE.length];
}

export default class Edge extends View {
  render() {
    const act = spaces().find((s) => s.active);
    return div().size_full().bg(machineColor(act?.machine ?? null));
  }
}
