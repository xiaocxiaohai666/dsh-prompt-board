#!/usr/bin/env node
/**
 * check-canvas-subgraph.mjs —— 前端「子图可视化展开」纯函数离线单测
 *
 * 不启动浏览器、不依赖 React：从 client.js 的 PBX-SUBGRAPH-PURE-BEGIN/END 标记里
 * 抽取纯函数段，在 Node 里执行，并用 Host 的 lib/canvas-uiapi.js 做等价性验证
 * （原图直接 uiToApi 的结果 == 展开后的画布图直接 uiToApi 的结果）。
 *
 * 用法：node scripts/check-canvas-subgraph.mjs
 * 退出码：全部通过 0；任一断言失败 1。
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { uiToApi } from "../lib/canvas-uiapi.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);
const CLIENT_PATH = join(ROOT, "client.js");

const BEGIN = "/* PBX-SUBGRAPH-PURE-BEGIN";
const END = "/* PBX-SUBGRAPH-PURE-END */";

const clientText = readFileSync(CLIENT_PATH, "utf8");
const b = clientText.indexOf(BEGIN);
const e = clientText.indexOf(END);
if (b < 0 || e < 0 || e <= b) {
  console.error("FAIL  client.js 缺少 PBX-SUBGRAPH-PURE-BEGIN/END 纯函数标记段");
  process.exit(1);
}
const pureSrc = clientText.slice(b, e + END.length);
/** 与 client.js 的 canvasNextLinkId 同口径：给抽取出来的纯函数注入，避免在测试里造两套实现。 */
function canvasNextLinkId(graph) {
  const links = graph && Array.isArray(graph.links) ? graph.links : [];
  let max = Math.max(0, Number(graph && graph.last_link_id) || 0);
  for (const l of links) {
    const num = Number(l && l[0]);
    if (Number.isFinite(num) && num > max) max = num;
  }
  return Math.floor(max) + 1;
}
const pure = new Function(
  "canvasNextLinkId",
  pureSrc +
    "\nreturn { canvasSubgraphDefs, canvasSubgraphDefOf, canvasSubgraphNodes, canvasExpandSubgraphNode, canvasExpandAllSubgraphs, canvasSubgraphColorOf, canvasSubgraphNameOf };",
)(canvasNextLinkId);
const { canvasSubgraphDefs, canvasSubgraphDefOf, canvasSubgraphNodes, canvasExpandSubgraphNode, canvasExpandAllSubgraphs } = pure;

let passCount = 0;
const failures = [];
async function check(name, fn) {
  try {
    await fn();
    passCount += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failures.push({ name, error: err });
    console.error(`FAIL  ${name}`);
    console.error(String(err?.stack || err).split("\n").slice(0, 8).map((l) => `      ${l}`).join("\n"));
  }
}

const node = (id, type, extra = {}) => Object.assign({
  id: String(id),
  type,
  pos: [0, 0],
  inputs: [],
  outputs: [],
  widgets_values_named: null,
  flags: {},
  mode: 0,
  order: 0,
}, extra);

/** 展开后 Host uiToApi 应该照常接受（画布图结构与 UI 格式兼容）。 */
function assertHostAccepts(graph) {
  const res = uiToApi(graph, {});
  assert.ok(res && res.api && typeof res.api === "object");
  // 展开后的图中所有 link 端点都必须存在
  const ids = new Set(graph.nodes.map((n) => String(n.id)));
  for (const l of graph.links) {
    assert.ok(ids.has(String(l[1])), `link ${l[0]} 的源节点 ${l[1]} 不存在`);
    assert.ok(ids.has(String(l[3])), `link ${l[0]} 的目标节点 ${l[3]} 不存在`);
  }
  return res;
}

/** 所有返回的 api 引用都能在 api key 里找到（不产生悬空引用）。 */
function assertNoDangling(api) {
  for (const [nid, n] of Object.entries(api)) {
    for (const [k, v] of Object.entries(n.inputs || {})) {
      if (!Array.isArray(v) || v.length !== 2) continue;
      if (typeof v[0] !== "string" && typeof v[0] !== "number") continue;
      if (typeof v[1] !== "number") continue;
      assert.ok(
        Object.prototype.hasOwnProperty.call(api, String(v[0])),
        `悬空引用：${nid}.${k} → ${JSON.stringify(v[0])} slot ${v[1]}`,
      );
    }
  }
}

const simpleDef = {
  id: "sg-simple",
  name: "Simple",
  inputs: [{ name: "x" }, { name: "num" }, { name: "txt" }],
  outputs: [{ name: "y" }],
  nodes: [
    {
      id: 1,
      type: "Echo",
      inputs: [
        { name: "x", type: "*", link: 10 },
        { name: "num", type: "INT", link: 11 },
        { name: "txt", type: "STRING", link: 12 },
      ],
      outputs: [{ name: "OUT", type: "*" }],
      widgets_values_named: { num: 0, txt: "" },
    },
    {
      id: 2,
      type: "Second",
      inputs: [{ name: "x", type: "*", link: 13 }, { name: "prev", type: "*", link: 15 }],
      outputs: [{ name: "OUT", type: "*" }],
    },
    { id: 3, type: "Reroute", inputs: [{ name: "", type: "*", link: 14 }], outputs: [{ name: "", type: "*" }] },
  ],
  links: [
    { id: 10, origin_id: -10, origin_slot: 0, target_id: 1, target_slot: 0 },
    { id: 11, origin_id: -10, origin_slot: 1, target_id: 1, target_slot: 1 },
    { id: 12, origin_id: -10, origin_slot: 2, target_id: 1, target_slot: 2 },
    { id: 13, origin_id: -10, origin_slot: 0, target_id: 2, target_slot: 0 },
    { id: 14, origin_id: 1, origin_slot: 0, target_id: 3, target_slot: 0 },
    { id: 15, origin_id: 3, origin_slot: 0, target_id: 2, target_slot: 1 },
    { id: 16, origin_id: 3, origin_slot: 0, target_id: -20, target_slot: 0 },
  ],
};

const simpleGraph = {
  nodes: [
    node("1", "Source", { pos: [0, 0], outputs: [{ name: "OUT", type: "*", links: [11] }], widgets_values_named: { value: "a" } }),
    node("10", "sg-simple", {
      pos: [300, 100],
      inputs: [
        { name: "x", type: "*", link: 11 },
        { name: "num", type: "INT", link: null },
        { name: "txt", type: "STRING", link: null },
      ],
      outputs: [{ name: "y", type: "*", links: [21, 22] }],
      widgets_values: [null, 7, "hi"],
    }),
    node("20", "Sink", { pos: [700, 100], inputs: [{ name: "images", type: "*", link: 21 }] }),
    node("21", "Sink", { pos: [700, 260], inputs: [{ name: "images", type: "*", link: 22 }] }),
  ],
  links: [
    [11, "1", 0, "10", 0, "*"],
    [21, "10", 0, "20", 0, "*"],
    [22, "10", 0, "21", 0, "*"],
  ],
  last_node_id: 21,
  last_link_id: 22,
  version: 0.4,
  definitions: { subgraphs: [simpleDef] },
};

await check("subgraph 识别：definitions.subgraphs 命中 / 未命中", () => {
  const defs = canvasSubgraphDefs(simpleGraph);
  assert.equal(defs.size, 1);
  assert.ok(canvasSubgraphDefOf(simpleGraph, "sg-simple"));
  assert.equal(canvasSubgraphDefOf(simpleGraph, "Echo"), null);
  assert.equal(canvasSubgraphNodes(simpleGraph).length, 1);
  assert.equal(canvasSubgraphNodes(simpleGraph)[0].id, "10");
});

await check("单层展开：节点 id 前缀 / -10 接到父层来源 / 多消费者各接 link / widget 字面量写入 / Reroute 输出追溯 / 两条 link 不冲突", () => {
  const before = JSON.stringify(simpleGraph);
  const res = canvasExpandSubgraphNode(simpleGraph, "10", {});
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.expanded, 2);
  assert.equal(JSON.stringify(simpleGraph), before, "纯函数不能改坏入参图");
  const g = res.graph;
  assert.deepEqual(g.nodes.map((n) => n.id).sort(), ["1", "10/1", "10/2", "20", "21"]);
  for (const n of g.nodes) assert.notEqual(n.type, "Reroute");
  assert.equal(g.nodes.some((n) => n.id === "10"), false, "实例节点应被移除");
  const echo = g.nodes.find((n) => n.id === "10/1");
  const second = g.nodes.find((n) => n.id === "10/2");
  assert.equal(echo.type, "Echo");
  assert.equal(second.type, "Second");
  // 子图输入 x 的父层来源是节点 1；两个内部消费者都要接（一个来源多条 link）
  const linksToEchoX = g.links.filter((l) => l[3] === "10/1" && l[4] === 0);
  const linksToSecondX = g.links.filter((l) => l[3] === "10/2" && l[4] === 0);
  assert.equal(linksToEchoX.length, 1);
  assert.equal(linksToSecondX.length, 1);
  assert.equal(String(linksToEchoX[0][1]), "1");
  assert.equal(String(linksToSecondX[0][1]), "1");
  // 实例 input num/txt 是 widget 字面量：写入内部节点控件，不产生 link
  assert.equal(echo.widgets_values_named.num, 7);
  assert.equal(echo.widgets_values_named.txt, "hi");
  assert.equal(g.nodes.find((n) => n.id === "20").inputs[0].link, g.links.find((l) => l[3] === "20")[0]);
  // 内部 Reroute 被追溯：node2.prev 来自 node1，输出 y 也来自 node1
  const prevLink = g.links.find((l) => l[3] === "10/2" && l[4] === 1);
  assert.ok(prevLink);
  assert.equal(String(prevLink[1]), "10/1");
  for (const sinkId of ["20", "21"]) {
    const l = g.links.find((x) => x[3] === sinkId);
    assert.equal(String(l[1]), "10/1", `父层 ${sinkId} 应改接到内部输出源`);
  }
  // linkId 重新分配且不重复；last_link_id 更新
  const lids = g.links.map((l) => l[0]);
  assert.equal(new Set(lids).size, lids.length);
  assert.ok(g.last_link_id >= Math.max(...lids.map(Number)));
  assert.ok(echo.title.startsWith("Simple · "));
  assert.equal(echo._pbxSubgraph.id, "sg-simple");
  assert.deepEqual(echo._pbxSubgraph.chain, ["sg-simple"]);
  assert.match(echo._pbxColor, /^#[0-9a-fA-F]{6}$/);
  assertHostAccepts(g);
});

await check("宿主等价性：展开后的画布图直接 uiToApi == 原图直接 uiToApi", () => {
  const original = uiToApi(simpleGraph, {});
  const expanded = canvasExpandSubgraphNode(simpleGraph, "10", {});
  const converted = uiToApi(expanded.graph, {});
  assert.deepEqual(converted.api, original.api);
  assertNoDangling(converted.api);
  assertNoDangling(original.api);
});

await check("子图输出映射：Primitive 字面量内联 / Reroute / mode 4 旁路 / mode 2 静音断开 + mode 保留", () => {
  const outDef = {
    id: "sg-out",
    name: "Out",
    inputs: [],
    outputs: [{ name: "w0" }, { name: "w1" }, { name: "w2" }, { name: "w3" }],
    nodes: [
      { id: 1, type: "PrimitiveNode", widgets_values: [640] },
      { id: 2, type: "PrimitiveNode", widgets_values: [7] },
      { id: 3, type: "Reroute", inputs: [{ name: "", type: "*", link: 2 }], outputs: [{ name: "", type: "*" }] },
      { id: 5, type: "LoadImage", outputs: [{ name: "IMAGE", type: "IMAGE" }], widgets_values_named: { image: "a.png" } },
      { id: 4, type: "BypassNode", mode: 4, inputs: [{ name: "image", type: "IMAGE", link: 3 }], outputs: [{ name: "IMAGE", type: "IMAGE" }] },
      { id: 6, type: "MutedNode", mode: 2, outputs: [{ name: "IMAGE", type: "IMAGE" }] },
    ],
    links: [
      { id: 1, origin_id: 1, origin_slot: 0, target_id: -20, target_slot: 0 },
      { id: 2, origin_id: 2, origin_slot: 0, target_id: 3, target_slot: 0 },
      { id: 3, origin_id: 5, origin_slot: 0, target_id: 4, target_slot: 0 },
      { id: 4, origin_id: 3, origin_slot: 0, target_id: -20, target_slot: 1 },
      { id: 5, origin_id: 4, origin_slot: 0, target_id: -20, target_slot: 2 },
      { id: 6, origin_id: 6, origin_slot: 0, target_id: -20, target_slot: 3 },
    ],
  };
  const g0 = {
    nodes: [
      node("10", "sg-out", {
        outputs: [{ name: "w0", type: "*", links: [21] }, { name: "w1", type: "*", links: [22] }, { name: "w2", type: "IMAGE", links: [23] }, { name: "w3", type: "IMAGE", links: [24] }],
      }),
      node("20", "Consumer", {
        inputs: [
          { name: "a", link: 21 },
          { name: "b", link: 22 },
          { name: "c", link: 23 },
          { name: "d", link: 24 },
        ],
        widgets_values_named: { keep: "x" },
      }),
    ],
    links: [
      [21, "10", 0, "20", 0, "*"],
      [22, "10", 1, "20", 1, "*"],
      [23, "10", 2, "20", 2, "IMAGE"],
      [24, "10", 3, "20", 3, "IMAGE"],
    ],
    last_node_id: 20,
    last_link_id: 24,
    version: 0.4,
    definitions: { subgraphs: [outDef] },
  };
  const res = canvasExpandSubgraphNode(g0, "10", {});
  assert.equal(res.ok, true, JSON.stringify(res));
  const g = res.graph;
  const ids = g.nodes.map((n) => n.id).sort();
  assert.deepEqual(ids, ["10/4", "10/5", "10/6", "20"]);
  for (const skipped of ["10/1", "10/2", "10/3"]) assert.equal(g.nodes.some((n) => n.id === skipped), false);
  assert.equal(g.nodes.find((n) => n.id === "10/4").mode, 4);
  assert.equal(g.nodes.find((n) => n.id === "10/6").mode, 2);
  const consumer = g.nodes.find((n) => n.id === "20");
  assert.equal(consumer.widgets_values_named.a, 640);
  assert.equal(consumer.widgets_values_named.b, 7);
  assert.equal(consumer.widgets_values_named.keep, "x");
  assert.equal(consumer.inputs[0].link, null);
  assert.equal(consumer.inputs[1].link, null);
  assert.equal(consumer.inputs[3].link, null);
  const cLink = g.links.find((l) => l[3] === "20" && l[4] === 2);
  assert.ok(cLink);
  assert.equal(String(cLink[1]), "10/5");
  assert.ok(res.warnings.some((w) => w.code === "break" && w.nodeId === "20" && w.slot === 3));
  // 宿主等价性（Host 会跳过 mode4/mode2 节点，结果应一致）
  const originalApi = uiToApi(g0, {});
  const converted = uiToApi(g, {});
  assert.deepEqual(converted.api, originalApi.api);
  assertNoDangling(converted.api);
});

await check("嵌套子图逐层展开：第一层保留内层实例，第二层展开后 id 变成 实例/内层实例/节点，结果与 Host 等价", () => {
  const innerDef = {
    id: "sg-inner",
    name: "Inner",
    inputs: [{ name: "x" }],
    outputs: [{ name: "y" }],
    nodes: [{ id: 1, type: "Echo", inputs: [{ name: "x", link: 1 }], outputs: [{ name: "OUT", type: "*" }] }],
    links: [
      { id: 1, origin_id: -10, origin_slot: 0, target_id: 1, target_slot: 0 },
      { id: 2, origin_id: 1, origin_slot: 0, target_id: -20, target_slot: 0 },
    ],
  };
  const outerDef = {
    id: "sg-outer",
    name: "Outer",
    inputs: [{ name: "x" }],
    outputs: [{ name: "y" }],
    nodes: [{ id: 1, type: "sg-inner", inputs: [{ name: "x", link: 1 }], outputs: [{ name: "OUT", type: "*" }] }],
    links: [
      { id: 1, origin_id: -10, origin_slot: 0, target_id: 1, target_slot: 0 },
      { id: 2, origin_id: 1, origin_slot: 0, target_id: -20, target_slot: 0 },
    ],
  };
  const g0 = {
    nodes: [
      node("1", "Source", { outputs: [{ name: "OUT", type: "*", links: [11] }] }),
      node("10", "sg-outer", { pos: [200, 100], inputs: [{ name: "x", link: 11 }], outputs: [{ name: "y", type: "*", links: [21] }], widgets_values: [null] }),
      node("20", "Sink", { pos: [600, 100], inputs: [{ name: "images", link: 21 }] }),
    ],
    links: [
      [11, "1", 0, "10", 0, "*"],
      [21, "10", 0, "20", 0, "*"],
    ],
    last_node_id: 20,
    last_link_id: 21,
    version: 0.4,
    definitions: { subgraphs: [outerDef, innerDef] },
  };
  const step1 = canvasExpandSubgraphNode(g0, "10", {});
  assert.equal(step1.ok, true);
  assert.deepEqual(step1.graph.nodes.map((n) => n.id).sort(), ["1", "10/1", "20"]);
  const nested = step1.graph.nodes.find((n) => n.id === "10/1");
  assert.equal(nested.type, "sg-inner");
  assert.ok(canvasSubgraphDefOf(step1.graph, nested.type));
  assert.deepEqual(nested._pbxSubgraph.chain, ["sg-outer"]);
  // 第一层展开后的图 Host 转换应等价于原图
  const origApi = uiToApi(g0, {}).api;
  assert.deepEqual(uiToApi(step1.graph, {}).api, origApi);
  assert.equal(step1.graph.links.some((l) => l[1] === "10/1" && l[3] === "20"), true);
  // 第二层展开
  const step2 = canvasExpandSubgraphNode(step1.graph, "10/1", {});
  assert.equal(step2.ok, true);
  assert.deepEqual(step2.graph.nodes.map((n) => n.id).sort(), ["1", "10/1/1", "20"]);
  const echo = step2.graph.nodes.find((n) => n.id === "10/1/1");
  assert.equal(echo.type, "Echo");
  assert.deepEqual(echo._pbxSubgraph.chain, ["sg-outer", "sg-inner"]);
  assert.match(echo.title, /^Inner · /);
  const linkToEcho = step2.graph.links.find((l) => l[3] === "10/1/1" && l[4] === 0);
  assert.ok(linkToEcho);
  assert.equal(String(linkToEcho[1]), "1");
  assert.equal(String(step2.graph.links.find((l) => l[3] === "20")[1]), "10/1/1");
  assert.deepEqual(uiToApi(step2.graph, {}).api, origApi);
  // 展开全部子图：直接从 g0 一次展开两层
  const all = canvasExpandAllSubgraphs(g0, {});
  assert.equal(all.ok, true);
  assert.equal(all.expanded, 2);
  assert.deepEqual(all.graph.nodes.map((n) => n.id).sort(), ["1", "10/1/1", "20"]);
  assert.deepEqual(uiToApi(all.graph, {}).api, origApi);
});

await check("展开空/无效定义返回错误码不改图；定义环（自引用 / A→B→A）跳过成环子实例并告警，ExpandAll 不死循环", () => {
  const emptyGraph = {
    nodes: [node("10", "sg-empty")],
    links: [],
    last_node_id: 10,
    last_link_id: 0,
    version: 0.4,
    definitions: { subgraphs: [{ id: "sg-empty", name: "Empty", inputs: [], outputs: [], nodes: [], links: [] }] },
  };
  const rEmpty = canvasExpandSubgraphNode(emptyGraph, "10", {});
  assert.equal(rEmpty.ok, false);
  assert.equal(rEmpty.code, "empty");
  assert.equal(rEmpty.graph, undefined);
  assert.equal(emptyGraph.nodes.length, 1);

  const rMissing = canvasExpandSubgraphNode(emptyGraph, "999", {});
  assert.equal(rMissing.ok, false);
  assert.equal(rMissing.code, "missing");
  const rNotSub = canvasExpandSubgraphNode({ nodes: [node("1", "Echo")], links: [] }, "1", {});
  assert.equal(rNotSub.ok, false);
  assert.equal(rNotSub.code, "notSubgraph");

  const selfDef = {
    id: "sg-self",
    name: "Self",
    inputs: [],
    outputs: [{ name: "y" }],
    nodes: [
      { id: 1, type: "sg-self", outputs: [{ name: "OUT", type: "*" }] },
      { id: 2, type: "Leaf", outputs: [{ name: "OUT", type: "*" }] },
    ],
    links: [{ id: 1, origin_id: 2, origin_slot: 0, target_id: -20, target_slot: 0 }],
  };
  const selfGraph = {
    nodes: [
      node("10", "sg-self", { outputs: [{ name: "y", type: "*", links: [21] }] }),
      node("20", "Sink", { inputs: [{ name: "images", link: 21 }] }),
    ],
    links: [[21, "10", 0, "20", 0, "*"]],
    last_node_id: 20,
    last_link_id: 21,
    version: 0.4,
    definitions: { subgraphs: [selfDef] },
  };
  const rSelf = canvasExpandSubgraphNode(selfGraph, "10", {});
  assert.equal(rSelf.ok, true);
  assert.ok(rSelf.warnings.some((w) => w.code === "cycle"));
  assert.equal(rSelf.graph.nodes.some((n) => String(n.type) === "sg-self"), false);
  assert.deepEqual(rSelf.graph.nodes.map((n) => n.id).sort(), ["10/2", "20"]);
  assert.equal(String(rSelf.graph.links.find((l) => l[3] === "20")[1]), "10/2");
  assert.deepEqual(uiToApi(rSelf.graph, {}).api, uiToApi(selfGraph, {}).api);

  // 已带同类型 ancestor 的实例：直接拒绝展开
  const chained = {
    nodes: [node("10/1", "sg-self", { _pbxSubgraph: { id: "sg-self", name: "Self", instance: "10", chain: ["sg-self"] } })],
    links: [],
    definitions: { subgraphs: [selfDef] },
  };
  const rChain = canvasExpandSubgraphNode(chained, "10/1", {});
  assert.equal(rChain.ok, false);
  assert.equal(rChain.code, "cycle");

  const loopDef = {
    id: "sg-loop",
    name: "Loop",
    inputs: [],
    outputs: [],
    nodes: [{ id: 1, type: "sg-loop" }],
    links: [],
  };
  const loopGraph = {
    nodes: [node("10", "sg-loop")],
    links: [],
    last_node_id: 10,
    last_link_id: 0,
    version: 0.4,
    definitions: { subgraphs: [loopDef] },
  };
  const rLoop = canvasExpandSubgraphNode(loopGraph, "10", {});
  assert.equal(rLoop.ok, false);
  assert.equal(rLoop.code, "cycle");
  const allLoop = canvasExpandAllSubgraphs(loopGraph, {});
  assert.equal(allLoop.expanded, 0);
  assert.deepEqual(allLoop.errors, ["cycle"]);

  const gAB = {
    nodes: [node("10", "sg-a", { outputs: [{ name: "y", type: "*", links: [] }] })],
    links: [],
    last_node_id: 10,
    last_link_id: 0,
    version: 0.4,
    definitions: {
      subgraphs: [
        {
          id: "sg-a", name: "A", inputs: [], outputs: [{ name: "y" }],
          nodes: [
            { id: 1, type: "sg-b" },
            { id: 3, type: "LeafA" },
          ],
          links: [],
        },
        {
          id: "sg-b", name: "B", inputs: [], outputs: [{ name: "y" }],
          nodes: [{ id: 1, type: "sg-a" }, { id: 4, type: "LeafB" }],
          links: [],
        },
      ],
    },
  };
  const allAB = canvasExpandAllSubgraphs(gAB, {});
  assert.ok(allAB.passes <= 8, "A→B→A 必须早停");
  assert.ok((allAB.errors || []).includes("cycle") || (allAB.warnings || []).some((w) => w.code === "cycle"));
  assert.equal(allAB.graph.nodes.some((n) => n.type === "sg-a" || n.type === "sg-b" && n._pbxSubgraph && n._pbxSubgraph.chain.includes("sg-a") && n.type === "sg-a"), false);
});

await check("布局：内部节点落在实例附近且不与既有节点重叠；展开后 definitions 保留、可继续展开下一层", () => {
  const res = canvasExpandSubgraphNode(simpleGraph, "10", {});
  assert.equal(res.ok, true);
  assert.ok(res.graph.definitions === simpleGraph.definitions || JSON.stringify(res.graph.definitions) === JSON.stringify(simpleGraph.definitions));
  const news = res.graph.nodes.filter((n) => n.id.startsWith("10/"));
  const olds = res.graph.nodes.filter((n) => !n.id.startsWith("10/"));
  assert.equal(news.length, 2);
  const rectOf = (n) => ({ x: n.pos[0], y: n.pos[1], w: Array.isArray(n.size) ? n.size[0] : 260, h: Array.isArray(n.size) ? n.size[1] : 140 });
  const overlap = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
  for (const n of news) {
    assert.ok(Number.isFinite(n.pos[0]) && Number.isFinite(n.pos[1]));
    assert.ok(Math.abs(n.pos[0] - 300) <= 3000 && Math.abs(n.pos[1] - 100) <= 3000, "应落在实例附近");
    for (const o of olds) assert.equal(overlap(rectOf(n), rectOf(o)), false, `新节点 ${n.id} 与 ${o.id} 重叠`);
  }
  assert.equal(overlap(rectOf(news[0]), rectOf(news[1])), false, "新节点之间不应重叠");
});

console.log("");
if (failures.length) {
  console.error(`结果：PASS ${passCount} / FAIL ${failures.length}`);
  for (const f of failures) console.error(`  - ${f.name}`);
  process.exit(1);
} else {
  console.log(`结果：PASS ${passCount} / FAIL 0`);
  process.exit(0);
}
