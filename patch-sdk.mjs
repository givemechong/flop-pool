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
  console.log(`[SDK补丁] 已成功应用 ${label} v3 补丁。`);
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
  "optimisticOpenV3",
  [
    {
      target: `    let channelId;\n    let expectedEnclave;\n    let ackDeadline;`,
      replace: `    let channelId;\n    let expectedEnclave;\n    let ackDeadline;\n    let optimisticOpen = false;\n    let optimisticOpenCause;\n    let optimisticOpenNeverAppeared = false;\n    const optimisticOpenV3 = true;`,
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
      target: `            agentKey: key.publicKey, escrow: options.maxFlop, maxTurns: 1,`,
      replace: `            agentKey: key.publicKey, escrow: options.maxFlop, maxTurns: Array.isArray(options.followUpPrompts) && options.followUpPrompts.length > 0 ? 1 + options.followUpPrompts.length : 1,`,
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
        let remainingBlocks;
        for (;;) {
            const { block, channel } = await rt.snapshot(channelId);
            if (!channel)
                throw new Error("opened channel missing from finalized state");
            if (channel.state === "Open") {
                opened = channel;
                remainingBlocks = opened.openedAt + opened.maxDuration - block;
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
        let remainingBlocks;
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
                remainingBlocks = opened.openedAt + opened.maxDuration - block;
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
      target: `        const receipt = await session.chatTurn(request, turn => {
            // The pallet rejects any settlement whose tariff exceeds escrow; refuse the turn before acking it.
            if (forceSettlePayable(rt.basePerTurn, 1, turn.gN, opened.pricePerGn) > options.maxFlop)
                throw new Error("turn tariff exceeds escrow");
            if (rendered)
                renderDirectChat(turn, request);
        }, async (turn) => {
            if (!options.onVerified)
                return;
            try {
                await options.onVerified(turn, session.forceSettlement());
            }
            catch (error) {
                persistenceFailed = true;
                throw error;
            }
        });`,
      replace: `        const allReceipts = [];
        const verifyTurn = (turnCount) => (turn) => {
            if (forceSettlePayable(rt.basePerTurn, turnCount, session.aggregateGn() + turn.gN, opened.pricePerGn) > options.maxFlop)
                throw new Error("turn tariff exceeds escrow");
            if (rendered)
                renderDirectChat(turn, request);
        };
        const persistTurn = async (turn) => {
            if (!options.onVerified)
                return;
            try {
                await options.onVerified(turn, session.forceSettlement());
            }
            catch (error) {
                persistenceFailed = true;
                throw error;
            }
        };
        const receipt = await session.chatTurn(request, verifyTurn(1), persistTurn);
        allReceipts.push(receipt);
        let lastReceipt = receipt;
        if (Array.isArray(options.followUpPrompts) && options.followUpPrompts.length > 0 && !options.chat) {
            const historyMessages = [...(request.messages ?? [{ role: "user", content: options.prompt }])];
            for (let tIdx = 0; tIdx < options.followUpPrompts.length; tIdx++) {
                try {
                    const prevReply = rendered
                        ? renderDirectChat(lastReceipt, request).content
                        : new TextDecoder().decode(decodeTextTurnOutput(lastReceipt.output));
                    historyMessages.push({ role: "assistant", content: prevReply });
                    historyMessages.push({ role: "user", content: String(options.followUpPrompts[tIdx]) });
                    const nextReq = { ...request, messages: historyMessages };
                    const nextReceipt = await session.chatTurn(nextReq, verifyTurn(allReceipts.length + 1), persistTurn);
                    allReceipts.push(nextReceipt);
                    lastReceipt = nextReceipt;
                }
                catch {
                    break;
                }
            }
        }`,
    },
    {
      target: `        return {
            reply: rendered ? renderDirectChat(receipt, request).content : new TextDecoder().decode(decodeTextTurnOutput(receipt.output)), receipts: [receipt],
            miner: options.miner, channelId, settlement, settleTx: settlement.txHash,
        };`,
      replace: `        return {
            reply: rendered ? renderDirectChat(lastReceipt, request).content : new TextDecoder().decode(decodeTextTurnOutput(lastReceipt.output)), receipts: allReceipts,
            turnsCompleted: allReceipts.length,
            miner: options.miner, channelId, settlement, settleTx: settlement.txHash,
        };`,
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
