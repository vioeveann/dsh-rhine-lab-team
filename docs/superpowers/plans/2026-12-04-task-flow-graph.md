# 任务流程图（A 方案）实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans or subagent-driven-development. Steps use checkbox (`- [ ]`) syntax.

**Goal:** 把只画单条链的「任务依赖图」换成以任务为根、前后收拢的自动排版流程图，节点显示任务标题。

**Architecture:** 数据侧补 `title`、`handoffFrom` 两个字段；客户端用三个关系（dependsOn / handoffFrom / continuesFrom）做上下游闭包，算最长路径深度分层，纯 SVG 渲染，只读。

**Tech Stack:** Node 22、原生 ESM、React（插件内联 bundle，无构建）、SVG。

**Spec:** `docs/superpowers/specs/2026-12-04-task-flow-graph-design.md`

## Global Constraints

- 版本保持 0.7.5，本轮不 push、不 publish；桌面 profile 用本地 tgz 覆盖安装。
- 客户端唯一来源是 `client.js`，`src/client/members.js` 已废弃，不碰。
- 不改调度、不改依赖队列；图只是只读视图。

## Review Focus

- 旧任务缺 `title` / `handoffFrom` 时不能崩，标题回落任务号。
- 图上不出现「等你验收」字样（此前已因误导隐藏）。
- 根在上游、下游都有分支时，节点不能重复、边不能指向图外。
- 同一列任务多时必须换行且画布可横向滚动。
- 环或自指（数据异常）不能让布局死循环。

---

### Task 1: host 补关系与标题

**Files:**
- Modify: `host/tools.js`（派活记账处）
- Modify: `host/team-mode.js`（`/dsh-team/tasks`、`/dsh-team/task`）
- Test: `test/task-flow.test.mjs`

**Interfaces:**
- Produces: 任务行新增 `title: string`（空串允许）、`handoffFrom: string`（空串允许）。

- [ ] **Step 1: 写失败测试（派活落 handoffFrom）**

在 `test/task-flow.test.mjs` 用 dispatch-batch 同款 fixture：先 `opts.tasks.set('t-prev', { taskId:'t-prev', bot:'a', status:'ready', cwd: root, chainId:'t-prev' })`，再派一件 `{ bot:'b', task:'写稿', fromTask:'t-prev' }`，断言 `opts.tasks.get(新任务号).handoffFrom === 't-prev'`。

- [ ] **Step 2: 跑测试确认失败**

`node --test test/task-flow.test.mjs` → 断言 `undefined === 't-prev'` 失败。

- [ ] **Step 3: 实现**

`host/tools.js` 派活 `tasks.set` 的对象里加 `handoffFrom: fromTask,`（`fromTask` 已在前面 `String(args?.fromTask ?? '').trim()`）。

- [ ] **Step 4: 写失败测试（列表下发 title / handoffFrom）**

`test/task-flow.test.mjs` 第二条：fake webServer + `installTeamMode`（照 `test/quickstart.test.mjs`），`tasks` Map 放一条 `{ taskId:'t-1', bot:'a', status:'ready', brief:{ task:'写一篇科普' }, handoffFrom:'t-0' }`，GET `/dsh-team/tasks`，断言 `tasks[0].title === '写一篇科普'`、`tasks[0].handoffFrom === 't-0'`。

- [ ] **Step 5: 实现**

`host/team-mode.js` 列表行对象加：
```js
title: entry.brief?.task ?? entry.brief?.goal ?? '',
handoffFrom: entry.handoffFrom ?? '',
```
单任务路由同样加两行。

- [ ] **Step 6: 跑测试 + check**

`node --test test/task-flow.test.mjs && npm run check` → 全过。

- [ ] **Step 7: Commit**

`git add host/tools.js host/team-mode.js test/task-flow.test.mjs && git commit -m "feat: record handoff relation and task titles for flow graph"`

### Task 2: 客户端图模型与流程图

**Files:**
- Modify: `client.js`（`TaskGraphDialog`，约 5336-5536）

**Interfaces:**
- Consumes: 任务行的 `taskId/bot/status/dependsOn/dependsOnMode/handoffFrom/continuesFrom/title/startedAt`。
- Produces: 组件 `TaskGraphDialog({ tasks, onClose, p })`，名字与 props 不变。

- [ ] **Step 1: 加纯函数**

在 `TaskGraphDialog` 前加：
- `flowRelations(task)`：返回 `[{ from, kind }]`，kind ∈ `dep` / `handoff` / `continue`；空值和图外任务跳过。
- `buildFlowGraph(tasks, rootId)`：返回 `{ nodes, edges, cols }`；上下游各自闭包取并集；深度=最长上游路径（迭代到不变，天然防环）。

- [ ] **Step 2: 重写对话框**

- 顶部：标题「任务流程」+ `${nodes.length} 件 · ${edges.length} 条关系`；
- 任务选择器（`<select>`，按 `startedAt` 倒序，选项 `${bot} · ${标题前20字}`）；默认根=最近一件；
- 「中止这条链」只对当前根任务发 `{ taskId, chain: true }`；
- SVG：列宽 168、列距 46、行距 64；依赖实线、交接/续作虚线，验收门边琥珀色；箭头复用现有 marker；
- 节点：标题截断 15 字 + `@bot · 状态`；状态色 `ready` 琥珀「已完成」、`accepted` 绿「已验收」、`running` 青「进行中」、红/灰其余；`<title>` 悬停全名+任务号；`onClick` 换根；
- 底部图例：「实线=依赖 · 虚线=交接/续作 · 琥珀=验收后放行 · 点击方框换根」。

- [ ] **Step 3: 空态与兼容**

无任务显示「还没有可画的任务」；旧任务缺字段回落任务号/不画虚线；容器 `overflow:auto` 支持横向滚动。

- [ ] **Step 4: 语法 + 回归**

`npm run check` → `syntax ok`；`npm test` → 全过（385 + 新增）。

- [ ] **Step 5: Commit**

`git add client.js docs/superpowers && git commit -m "feat: replace chain diagram with task flow graph"`

### Task 3: 文档、打包与安装验证

**Files:**
- Modify: `README.md`（依赖图一句改成任务流程）
- Modify: `docs/QUICKSTART.md`（如有「依赖图」措辞）

- [ ] **Step 1: 改文档措辞**，说明「任务流程」从当前任务前后收拢、点框换根。
- [ ] **Step 2:** `npm pack` → 解包覆盖 `C:\Users\Vioeve ann\.dsh\profiles\desktop\node_modules\dsh-rhine-lab-team`，校验 `client.js` 含 `buildFlowGraph`、`handoffFrom`。
- [ ] **Step 3:** 请博士刷新/重启，点「任务流程」实测截图。
