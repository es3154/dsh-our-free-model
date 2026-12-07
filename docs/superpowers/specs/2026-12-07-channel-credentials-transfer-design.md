# 渠道配置导入导出（账号 + 凭据）

日期：2026-12-07
状态：已确认，待实现

## 目标

把一台机器上的渠道**账号与凭据**搬到另一台机器，不必逐个重新扫码登录。
排除项明确：模型开关、渠道排序、轮询次数、防封参数、自选分组、合并/预分配
设置、台账数据 —— 一律不进包，导入时也不碰。

## 数据来源

| 内容 | 位置 | 读法 |
| --- | --- | --- |
| 账号清单 | `<home>/channel-pack/state.json` 的 `accounts` | 直接读 JSON（与 `account-expiry.js` 同一口径） |
| 凭据本体 | 宿主 credentials 服务（`refs`，落盘于 `.credentials.yaml`） | `credentials.resolve(credentialRef(name))` |
| 写入凭据 | 同上 | `credentials.set(credentialRef(name), value)` |

账号记录只取这些字段：`id / provider / nickname / enabled / credentialRef /
refreshable / createdAt / expiresAt`。`dailyUsage` 不带（日限已停用，且跨机计数
无意义）。

## 包结构

外层是密文信封（唯一落盘的形态）：

```json
{
  "format": "dsh-our-free-model/channel-credentials",
  "version": 1,
  "kdf": { "name": "PBKDF2-SHA256", "iterations": 200000, "salt": "<base64>" },
  "iv": "<base64>",
  "tag": "<base64>",
  "ciphertext": "<base64>"
}
```

解开后的明文：

```json
{
  "version": 1,
  "exportedAt": "2026-12-07T10:00:00.000Z",
  "accounts": [ { "id": "...", "provider": "...", "credentialRef": "...", "...": "..." } ],
  "credentials": { "TRAE_ACCOUNT_9A4EC8C2": "<原始凭据串>" }
}
```

`credentials` 的键就是账号的 `credentialRef`；没有对应凭据的账号，其 ref 不出现
在表里，导入侧据此标记「缺凭据」。

### 加解密

- 算法 AES-256-GCM；密钥 `PBKDF2-SHA256(passphrase, salt, 200000, 32 bytes)`；
  salt 16 字节随机，IV 12 字节随机，tag 由 GCM 产出。
- 口令错误或文件被改：解密抛错，调用方统一报「口令不对或文件已损坏」，
  **不做部分解析**，不写入任何东西。
- 口令只在内存里过一遍：不落盘、不进日志、不进错误消息。

## 导入合并

以 `account.id` 为准 upsert：

- 目标机没有这个 id → 追加；
- 已有这个 id → 覆盖 `provider / nickname / enabled / credentialRef /
  refreshable / createdAt / expiresAt`；
- 目标机多出来的账号 → **原样保留**，不删；
- 凭据按 ref 写入（覆盖同名 ref）；写入失败（服务拒绝）逐条计入失败清单，
  不中断其余账号；
- 其余任何设置（模型开关、策略、防封、分组）**一律不动**。

导入完成后触发一次目录重建（`refreshChannelCatalog` + `syncAggregateCatalog`），
让新账号当场可用，不必重启。

幂等性：同一个包重复导入，结果是账号数不变、内容相同。

## HTTP 接口

挂在插件自己的前缀 `/api/our-free-model` 下，沿用该路由既有的信任栅栏：

- `POST /channel-export`　`{ passphrase }` → `{ file: "<信封 JSON 文本>", filename, accounts, credentials }`
- `POST /channel-import/preview`　`{ envelope, passphrase }` →
  `{ accounts: {added, updated}, credentials: {written, missing}, providers: [...] }`
- `POST /channel-import`　`{ envelope, passphrase, confirm: true }` → 同 preview 结构 + `applied: true`

`preview` 与 `import` 共用同一份解析与比对逻辑，区别只在最后是否落盘。

## 前端

渠道管理页顶部（账号轮询开关那一行右侧）加两个按钮：

- **导出配置**：弹密码框（输入两次，不一致则拒绝）→ 调 `/channel-export` →
  用 Blob 下载 `ofm-channels-<日期>.ofmkey`。对话框里写明「此文件等同于
  账号钥匙串，请勿外传」。
- **导入配置**：选文件 → 输密码 → 调 `/channel-import/preview` → 展示
  「新增 N 个 / 更新 M 个 / 凭据 K 条 / 缺凭据 X 个 / 涉及渠道」→ 确认后调
  `/channel-import`。

## 降级

- 没有 `credentials` 服务（headless 组合）：导出只含账号、`credentials` 为空，
  响应里带 `credentialsAvailable: false`，前端标注「本次不含凭据」。
- 读不到 `state.json`：导出直接失败并说明原因（空包比错包更糟）。
- 导入时 `state.json` 不可写：整次导入失败，不写凭据（避免账号与凭据不同步）。

## 测试（`scripts/channel-transfer-test.mjs`）

1. 加解密往返：同一口令解开得到同一份明文；信封里不含明文子串。
2. 错口令：解密抛错，错误消息不含口令。
3. 合并：新增 / 更新 / 保留他机额外账号 / `dailyUsage` 不写入。
4. 凭据缺失：账号保留、`missing` 计数正确、不因缺凭据中断。
5. 凭据写入失败：计入失败清单，其余账号照常写入。
6. 幂等：同一包导入两次，账号数不变。

## 不做

- 不碰 `vendor/channel-pack`，不需要重编 `pack.js`。
- 不做渠道模型目录、台账、看板的迁移。
- 不做「整份覆盖」模式。
