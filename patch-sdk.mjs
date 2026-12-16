import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const sdkRoots = [
  path.join(here, "node_modules", "@flop-labs", "sdk", "dist", "compute-channel"),
  path.join(here, "..", "node_modules", "@flop-labs", "sdk", "dist", "compute-channel"),
];

const sdkDir = sdkRoots.find((p) => fs.existsSync(path.join(p, "direct-session.js")));
if (!sdkDir) {
  console.log("[SDK补丁] 未找到 @flop-labs/sdk，跳过补丁。");
  process.exit(0);
}

function applyPatchFile(filePath, marker, replacements, label) {
  if (!fs.existsSync(filePath)) return;
  const bakPath = `${filePath}.bak`;
  let raw = fs.readFileSync(filePath, "utf8");
  if (raw.includes(marker)) {
    console.log(`[SDK补丁] ${label} 已就绪。`);
    return;
  }
  if (fs.existsSync(bakPath)) {
    raw = fs.readFileSync(bakPath, "utf8");
  } else {
    fs.writeFileSync(bakPath, raw, "utf8");
  }
  const content = raw.replace(/\r\n/g, "\n");
  for (let i = 0; i < replacements.length; i += 1) {
    if (!content.includes(replacements[i].target)) {
      console.warn(`[SDK补丁] 警告: ${label} 第 ${i + 1} 段与当前 SDK 版本不匹配，跳过修改。`);
      return;
    }
  }
  let updated = content;
  for (const { target, replace } of replacements) {
    updated = updated.replace(target, () => replace);
  }
  fs.writeFileSync(filePath, updated, "utf8");
  console.log(`[SDK补丁] 已成功应用 ${label} v2 补丁。`);
}

applyPatchFile(
  path.join(sdkDir, "direct-offers.js"),
  "flopPoolPatchV2",
  [
    {
      target: `    const [at, header] = await Promise.all([api.at(head), api.rpc.chain.getHeader(head)]);\n    const block = BigInt(header.number.toString());`,
      replace: `    /* flopPoolPatchV2 */\n    const [at, header, bestHeader] = await Promise.all([api.at(head), api.rpc.chain.getHeader(head), api.rpc.chain.getHeader()]);\n    const block = BigInt(header.number.toString());\n    const bestBlock = BigInt(bestHeader.number.toString());`,
    },
    {
      target: `        // A failed chain read cannot establish an unused nonce.\n        const used = await at.query.computeChannel.usedOfferNonces(miner, signed.offer.nonce);\n        if (used.isSome === false)\n            offers.push(signed);`,
      replace: `        if (signed.offer.expiry <= bestBlock + 2n)\n            continue;\n        // A failed chain read cannot establish an unused nonce.\n        const [used, usedBest] = await Promise.all([\n            at.query.computeChannel.usedOfferNonces(miner, signed.offer.nonce),\n            api.query.computeChannel.usedOfferNonces(miner, signed.offer.nonce),\n        ]);\n        if (used.isSome === false && usedBest.isSome === false)\n            offers.push(signed);`,
    },
  ],
  "direct-offers.js"
);

applyPatchFile(
  path.join(sdkDir, "direct-session.js"),
  "optimisticOpenV2",
  [
    {
      target: `    let channelId;\n    let expectedEnclave;\n    let ackDeadline;`,
      replace: `    let channelId;\n    let expectedEnclave;\n    let ackDeadline;\n    let optimisticOpen = false;\n    let optimisticOpenCause;\n    let optimisticOpenNeverAppeared = false;\n    const optimisticOpenV2 = true;`,
    },
    {
      target: `        let opened;
        try {
            opened = await rt.chain.openChannelWithOffer(open);
        }
        catch (cause) {
            if (cause instanceof FinalizedTransactionError)
                throw cause;
            throw new DirectSessionError("offer open outcome unknown; reconcile this channel at finality before retrying", expectedId, { cause });
        }
        channelId = opened.channelId;
        expectedEnclave = signed.offer.enclaveKey;`,
      replace: `        let opened;
        try {
            opened = await rt.chain.openChannelWithOffer(open);
        }
        catch (cause) {
            if (cause instanceof FinalizedTransactionError)
                throw cause;
            const rawMsg = \`\${cause instanceof Error ? cause.message : String(cause)} \${cause?.cause instanceof Error ? cause.cause.message : String(cause?.cause || "")}\`;
            const definiteRejection = cause?.status === "Invalid"
                || /Tx failed:|1010:|Invalid Transaction|FundsUnavailable|Inability to pay|OfferNonceUsed|MinerCapacityFullyReserved|OfferExpired|OfferOpenFailed|BadProof|AncientBirthBlock|finalized_failed|Rejected/i.test(rawMsg);
            if (definiteRejection) {
                throw new DirectSessionError(\`offer open rejected before lock: \${rawMsg.trim()}\`, expectedId, { cause });
            }
            optimisticOpen = true;
            optimisticOpenCause = cause;
            channelId = expectedId;
            expectedEnclave = signed.offer.enclaveKey;
        }
        if (!optimisticOpen) {
            channelId = opened.channelId;
            expectedEnclave = signed.offer.enclaveKey;
        }`,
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
                if (optimisticOpen && missingPolls < 45) {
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
            throw failed("open submission outcome unknown; channel did not appear on finalized chain", optimisticOpenCause);
        }
        try {
            if (session && session.turnsVerified() > 0) {`,
    },
  ],
  "direct-session.js"
);
