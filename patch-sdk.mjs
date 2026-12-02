import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const candidates = [
  path.join(here, "node_modules", "@flop-labs", "sdk", "dist", "compute-channel", "direct-session.js"),
  path.join(here, "..", "node_modules", "@flop-labs", "sdk", "dist", "compute-channel", "direct-session.js"),
];

const targetPath = candidates.find((p) => fs.existsSync(p));
if (!targetPath) {
  console.log("[SDK补丁] 未找到 @flop-labs/sdk，跳过补丁。");
  process.exit(0);
}

const raw = fs.readFileSync(targetPath, "utf8");
const content = raw.replace(/\r\n/g, "\n");

if (content.includes("optimisticOpenNeverAppeared")) {
  console.log("[SDK补丁] optimistic-open 补丁已就绪。");
  process.exit(0);
}

const replacements = [
  {
    target: `    let channelId;\n    let expectedEnclave;\n    let ackDeadline;`,
    replace: `    let channelId;\n    let expectedEnclave;\n    let ackDeadline;\n    let optimisticOpen = false;\n    let optimisticOpenCause;\n    let optimisticOpenNeverAppeared = false;`,
  },
  {
    target: `        let opened;
        try {
            opened = await rt.chain.forceOpen(open);
        }
        catch (cause) {
            throw new DirectSessionError("open submission outcome unknown; retain the original intent and reconcile before retrying", preparedId, { cause });
        }
        if (options.onPrepared && !u8aEq(opened.channelId, preparedId)) {
            throw new DirectSessionError("opened channel differs from the persisted intent", preparedId);
        }
        channelId = opened.channelId;
        ackDeadline = opened.ackDeadline;`,
    replace: `        let opened;
        try {
            opened = await rt.chain.forceOpen(open);
        }
        catch (cause) {
            const msg = cause instanceof Error ? cause.message : String(cause);
            const definiteRejection = cause instanceof FinalizedTransactionError
                || /Tx failed:|Invalid Transaction|FundsUnavailable|finalized_failed|Rejected/i.test(msg);
            if (definiteRejection) {
                throw new DirectSessionError("open submission rejected on chain", preparedId, { cause });
            }
            optimisticOpen = true;
            optimisticOpenCause = cause;
            channelId = preparedId;
            ackDeadline = undefined;
        }
        if (!optimisticOpen) {
            if (options.onPrepared && !u8aEq(opened.channelId, preparedId)) {
                throw new DirectSessionError("opened channel differs from the persisted intent", preparedId);
            }
            channelId = opened.channelId;
            ackDeadline = opened.ackDeadline;
        }`,
  },
  {
    target: `            if (channel.state === "PendingAck" && ackDeadline !== undefined && block > ackDeadline) {
                await recover("expire_force_open", "FORCE_OPEN_EXPIRED", () => rt.chain.expireForceOpen(channelId));
                return;
            }`,
    replace: `            if (channel.state === "PendingAck" && ackDeadline !== undefined && block > ackDeadline) {
                await recover("expire_force_open", "FORCE_OPEN_EXPIRED", () => rt.chain.expireForceOpen(channelId));
                return;
            }
            if (channel.state === "PendingAck" && ackDeadline === undefined) {
                if (block > channel.openedAt + 20n) {
                    await recover("expire_force_open", "FORCE_OPEN_EXPIRED", () => rt.chain.expireForceOpen(channelId));
                    return;
                }
            }`,
  },
  {
    target: `        let opened;
        for (;;) {
            const { block, channel } = await rt.snapshot(channelId);
            if (!channel)
                throw new Error("opened channel missing from finalized state");
            if (channel.state === "Open") {
                opened = channel;
                break;
            }
            if (channel.state !== "PendingAck")
                throw new Error(\`unexpected channel state \${channel.state}\`);
            if (ackDeadline !== undefined && block > ackDeadline) {
                ackTimedOut = true;
                throw new Error("miner acknowledgement timed out");
            }
            await rt.pause();
        }`,
    replace: `        let opened;
        let missingPolls = 0;
        let pendingAckPolls = 0;
        for (;;) {
            const { block, channel } = await rt.snapshot(channelId);
            if (!channel) {
                if (optimisticOpen && missingPolls < 30) {
                    missingPolls += 1;
                    await rt.pause();
                    continue;
                }
                if (optimisticOpen) {
                    optimisticOpenNeverAppeared = true;
                }
                throw new Error("opened channel missing from finalized state");
            }
            if (channel.state === "Open") {
                opened = channel;
                break;
            }
            if (channel.state !== "PendingAck")
                throw new Error(\`unexpected channel state \${channel.state}\`);
            if (ackDeadline !== undefined && block > ackDeadline) {
                ackTimedOut = true;
                throw new Error("miner acknowledgement timed out");
            }
            if (ackDeadline === undefined) {
                pendingAckPolls += 1;
                if (pendingAckPolls >= 90) {
                    ackTimedOut = true;
                    throw new Error("miner acknowledgement timed out");
                }
            }
            await rt.pause();
        }`,
  },
  {
    target: `        try {
            if (session && session.turnsVerified() > 0) {`,
    replace: `        if (optimisticOpenNeverAppeared) {
            throw failed("open submission outcome unknown; channel did not appear on finalized chain", optimisticOpenCause ?? cause);
        }
        try {
            if (session && session.turnsVerified() > 0) {`,
  },
];

for (let i = 0; i < replacements.length; i += 1) {
  if (!content.includes(replacements[i].target)) {
    console.warn(`[SDK补丁] 警告: 当前 @flop-labs/sdk 版本与补丁第 ${i + 1} 段不匹配，跳过修改以保证安全。`);
    process.exit(0);
  }
}

const bakPath = `${targetPath}.bak`;
if (!fs.existsSync(bakPath)) {
  fs.writeFileSync(bakPath, raw, "utf8");
}

let updated = content;
for (const { target, replace } of replacements) {
  updated = updated.replace(target, () => replace);
}

fs.writeFileSync(targetPath, updated, "utf8");
console.log("[SDK补丁] 已成功应用 optimistic-open 补丁（原文件已备份为 direct-session.js.bak）。");
