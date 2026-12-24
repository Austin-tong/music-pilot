## 变更目的

<!-- 为什么改：问题/需求一句话 -->

## 变更内容

<!-- 改了什么：主要文件与行为变化 -->

## 测试结果

- [ ] `npm ci && npx tsc --noEmit` 通过
- [ ] `npm run verify` 通过（记录场景和断言数，含编译产物冒烟与仓库自检）
- [ ] 如触及 `formal/` 或核心状态机：TLC 核心配置（`Sync-ci.cfg`、`Race-ci-web.cfg`、`Race-ci-published.cfg`）0 违例

实测输出摘要：

```
粘贴关键输出
```

## 是否触及核心状态机 / TLA+ 对齐

- [ ] 否
- [ ] 是：涉及 `src/core/engine.ts` / `src/core/ledger.ts` / `src/core/store.ts` / `src/platforms/adapters.ts` / `src/platforms/soda-select.ts` / `src/platforms/httpc.ts` / `formal/**`
  - 对应不变量（I1–I5 / Reopen / I2Contract）与模型改动：
  - 完整图（`Sync.cfg` / `Race.cfg`）是否复跑、结论：

## 影响范围

- [ ] 只读预览 / 计划生成
- [ ] 写入路径（`target.add`）
- [ ] 账本 / 锁 / 作用域隔离
- [ ] 本地网页与接口
- [ ] 文档与 CI

回滚方式：

## 独立验收

- [ ] 需要独立 QA / 实测验收（涉及真实平台行为时必填）
- 验收结论：
