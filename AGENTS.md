# 项目约定

## Sub2API 巡检

除非用户明确限定范围，提到「巡检」时默认同时包含三个入口。修改巡检逻辑时，逐一核对这三个入口。

| 入口 | 调用路径 |
| --- | --- |
| 单账号巡检 | 账号行「巡检」按钮 → `POST /api/sub2api/relogin`（按邮箱匹配） |
| 手动全量巡检 | `POST /api/sub2api/monitor/check` → `runSub2ApiMonitor("manual")` |
| 后台定时巡检 | `scheduleSub2ApiMonitor` → `runSub2ApiMonitor("scheduled")` |

三个入口在 `src/console-server.mjs` 的 `forceReloginJob` 共用巡检重登逻辑。账号行的「重新登录并授权」是独立操作。
