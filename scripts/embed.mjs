// python/ich_compute.py を ui.js の <python> の間へ写す（ui.js は 1 ファイルで配信されるため）。
import fs from "node:fs";

export function embed(ui, py) {
  if (py.includes("`") || py.includes("${")) throw new Error("ich_compute.py に ` か ${ があると埋め込めません");
  const re = /\/\/ <python>\n[\s\S]*?\/\/ <\/python>/;
  if (!re.test(ui)) throw new Error("ui.js に <python> の目印がありません");
  return ui.replace(re, () => "// <python>\nexport const PY = String.raw`\n" + py + "`;\n// </python>");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const root = new URL("..", import.meta.url);
  const ui = new URL("ui.js", root);
  fs.writeFileSync(ui, embed(fs.readFileSync(ui, "utf8"), fs.readFileSync(new URL("python/ich_compute.py", root), "utf8")));
  console.log("ui.js を更新しました");
}
