import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn, execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Dispatcher, ProxyAgent, setGlobalDispatcher, getGlobalDispatcher } from "undici";
import { ApiPromise, WsProvider } from "@polkadot/api";
import { Keyring } from "@polkadot/keyring";
import { cryptoWaitReady, mnemonicGenerate } from "@polkadot/util-crypto";
import { u8aToHex } from "@polkadot/util";
import { randomInt, randomBytes } from "node:crypto";
import {
  claimTestnetAgentFunds,
  runDirectSession,
  FLOP_NETWORK_PROFILES,
  FLOP_SS58_FORMAT,
} from "@flop-labs/sdk";

const TESTNET = FLOP_NETWORK_PROFILES.testnet;
const PRIMARY_PUBLIC_RPC = "wss://flop-testnet-rpc.publicnode.com";
const PUBLIC_RPC_ENDPOINTS = [PRIMARY_PUBLIC_RPC, TESTNET.rpc];
const SCRIPT_VERSION = "v4.31";
const SCRIPT_CHANGELOG = "v4.6-v4.31合并更新：1)适配新Voucher公式(min(escrow,Gn*2e-8))，升级低托管(大单默认2.0f)+单通道多轮连续对话(大单5轮/小单3轮，上下文累加拉高Gn与出券效率)；2)SDK补丁升级v3支持0.17.2多轮与安全早停结算；3)新增社区32B-FP8节点；4)保留慢矿工重罚+50x熔断+0.50f自定义节点+publicnode高速RPC+异步领水";
const PICKER_BASE = "https://live.138-201-203-184.sslip.io";
const FLOPMESH_MINERS_URL = "https://flopmesh.com/api/miners";
const FLOPMESH_INDEXER_URL = "https://flopmesh.com";
const MAILBOX_INDEXER_URL = "https://mailbox.testnet.flop.network";
const PROXIES_FILE = path.resolve(process.cwd(), "proxies.txt");
const WALLETS_FILE = path.resolve(process.cwd(), "wallets.txt");
const CUSTOM_MINERS_FILE = path.resolve(process.cwd(), "custom_miners.txt");
const REMOTE_CUSTOM_MINERS_URLS = [
  "https://raw.githubusercontent.com/givemechong/flop-pool/main/custom_miners.txt",
  "https://cdn.jsdelivr.net/gh/givemechong/flop-pool@main/custom_miners.txt",
];
const REMOTE_VERSION_URLS = [
  "https://raw.githubusercontent.com/givemechong/flop-pool/main/version.json",
  "https://cdn.jsdelivr.net/gh/givemechong/flop-pool@main/version.json",
];
const STATE_FILE = path.resolve(process.cwd(), ".flop-pool-state.json");
const STATS_FILE = path.resolve(process.cwd(), "stats.txt");
const FAUCET_LOG_FILE = path.resolve(process.cwd(), "faucet.log");
const INFERENCE_LOG_FILE = path.resolve(process.cwd(), "inference.log");
const REFUND_LOG_FILE = path.resolve(process.cwd(), "refund.log");
const ONE_FLOP = 10n ** 18n;
const AGENT_VOUCHER_ASSET_ID = "0x9eeb574d95c5fec6786b691f65a4b78ca519c5241883113a15418f44f7f076ee";
const BASE_CHANNEL_FEE_FLOP = 0.0115;
const MAX_MINER_CONCURRENCY = 3;
const MAX_LARGE_IN_FLIGHT = 18;
const MAX_TOTAL_INFERENCES = 6;
const MIN_INFER_FLOP = 0.60;
const MAX_SAFE_FEE_MULTIPLIER = Number(process.env.MAX_FEE_MULTIPLIER) > 0 ? Number(process.env.MAX_FEE_MULTIPLIER) : 48;
const LARGE_MAX_TOKENS = Math.max(256, Math.min(2048, Number(process.env.LARGE_MAX_TOKENS) || 512));
const LARGE_ESCROW_FLOP = Math.max(1.0, Math.min(9.8, Number(process.env.LARGE_ESCROW_FLOP) || 2.0));
const LARGE_MULTI_TURNS = Math.max(1, Math.min(10, Number(process.env.MULTI_TURN_COUNT) || 5));
const SMALL_MULTI_TURNS = Math.max(1, Math.min(6, Number(process.env.SMALL_TURN_COUNT) || 3));

const pick = (arr) => arr[randomInt(0, arr.length)];
const sampleN = (arr, n) => {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = randomInt(0, i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, Math.min(n, copy.length));
};
const randFloat = (min, max, decimals = 2) => {
  const factor = 10 ** decimals;
  return (randomInt(Math.round(min * factor), Math.round(max * factor) + 1) / factor).toFixed(decimals);
};
const randHex = (bytes = 4) => randomBytes(bytes).toString("hex");
const countWords = (str) => String(str || "").trim().split(/\s+/).filter(Boolean).length;

const PERSONAS = [
  "Acting as a Principal Systems Architect",
  "From the perspective of a Staff Site Reliability Engineer",
  "You are a Senior Infrastructure & Performance Engineer",
  "Stepping in as a Lead Distributed Systems Reviewer",
  "In the role of a Principal Security & Risk Analyst",
  "As a Staff Backend & Data Platform Engineer",
];

const OPENERS = [
  "examine the following production telemetry and technical specification carefully.",
  "review the captured runtime artifacts and operational context below.",
  "audit the attached system snapshot, metrics, and configuration details.",
  "analyze the real-world engineering dataset and incident evidence provided here.",
  "evaluate the production trace and architecture parameters detailed below.",
];

const ANGLES = [
  "Focus on root-cause isolation, cascading failure paths, and concrete remediation steps.",
  "Prioritize quantitative risk assessment, bottleneck attribution, and actionable fixes.",
  "Deliver an executive-ready technical post-mortem with exact configuration/code changes.",
  "Construct a structured risk matrix, trade-off comparison, and phased hardening plan.",
  "Identify hidden concurrency or scaling hazards and provide production-grade refactoring.",
];

const CLOSERS = [
  "Keep your analysis grounded in the exact numbers and identifiers above, targeting 400-500 words.",
  "Reference specific metrics and symbols from the context; write a clear 400-500 word response.",
  "Avoid generic advice—cite the observed values directly and aim for roughly 400-500 words.",
  "Structure your findings into numbered sections totaling approximately 400-500 words.",
];

function wrapPrompt(bodyLines, extraPoolFn, questions) {
  const header = `${pick(PERSONAS)}, ${pick(OPENERS)} ${pick(ANGLES)}`;
  const footer = `${questions.map((q, i) => `${i + 1}. ${q}`).join("\n")}\n\n${pick(CLOSERS)} /no_think`;

  const lines = [...bodyLines];
  let prompt = `${header}\n\n${lines.join("\n")}\n\nQuestions:\n${footer}`;
  let words = countWords(prompt);

  let guard = 0;
  while (words < 570 && guard < 250) {
    lines.push(extraPoolFn(guard));
    prompt = `${header}\n\n${lines.join("\n")}\n\nQuestions:\n${footer}`;
    words = countWords(prompt);
    guard++;
  }
  while (words > 730 && lines.length > 10) {
    lines.pop();
    prompt = `${header}\n\n${lines.join("\n")}\n\nQuestions:\n${footer}`;
    words = countWords(prompt);
  }
  return prompt;
}

function genIncidentLogs() {
  const cluster = `prod-${pick(["us-east-1", "eu-central-1", "ap-southeast-1", "us-west-2"])}-eks-${randomInt(1, 9)}`;
  const svcA = pick(["auth-gateway", "checkout-api", "ledger-core", "edge-router"]);
  const svcB = pick(["redis-session", "pg-primary", "kafka-ingest", "grpc-scorer"]);
  const baseTs = Date.now() - randomInt(3600, 86400) * 1000;
  const lineCount = randomInt(32, 44);

  const mkLog = (i) => {
    const ts = new Date(baseTs + i * randomInt(180, 950)).toISOString();
    const pod = `${svcA}-${randHex(3)}-${randHex(2)}`;
    const lat = randomInt(12, 11800);
    const code = pick([200, 200, 429, 502, 503, 504]);
    const err = code >= 500
      ? pick(["ECONNRESET", "ETIMEDOUT", "upstream_reset_before_response_started", "pool_exhausted", "DEADLINE_EXCEEDED"])
      : "ok";
    return `${ts} level=${code >= 500 ? "ERROR" : "WARN"} cluster=${cluster} pod=${pod} upstream=${svcB} status=${code} latency_ms=${lat} trace=${randHex(6)} msg="${err} retry=${randomInt(0, 4)} queue_depth=${randomInt(40, 1900)}"`;
  };

  const body = [
    `Incident Snapshot: Cluster=${cluster}, Primary=${svcA}, Dependency=${svcB}, PeakRPS=${randomInt(18000, 95000)}`,
    "--- Captured Log Stream ---",
  ];
  for (let i = 0; i < lineCount; i++) body.push(mkLog(i));

  return wrapPrompt(body, (idx) => mkLog(lineCount + idx), [
    `Pinpoint the primary failure trigger between ${svcA} and ${svcB} based on the latency and status transitions.`,
    "Explain how retry amplification and queue-depth growth contributed to the cascading degradation.",
    "Propose exact circuit-breaker, timeout, and connection-pool parameters to isolate future faults.",
    "Define canary-rollout abort thresholds that would catch this regression within 2 minutes.",
  ]);
}

function genDataTableAnalysis() {
  const org = `${pick(["Apex", "Nova", "Vanguard", "Pulse", "Stratos", "Meridian"])}-${pick(["Cloud", "Protocol", "Labs", "Finance"])}`;
  const currency = pick(["USD", "USDC", "EUR"]);
  const regions = sampleN(["NA-Enterprise", "EU-MidMarket", "APAC-Growth", "LATAM-SMB", "Self-Serve", "Institutional"], 4);

  const mkRow = (q, seg) => {
    const rev = randomInt(450, 4800);
    const gm = randFloat(58, 84, 1);
    const ndr = randomInt(88, 124);
    const cac = randomInt(1200, 18500);
    const churn = randFloat(1.1, 8.9, 1);
    const slippage = randFloat(0.05, 1.45, 2);
    return `| ${q} | ${seg} | ${rev}k ${currency} | ${gm}% | ${ndr}% | ${cac} ${currency} | ${churn}% | ${slippage}% |`;
  };

  const body = [
    `Organization: ${org} | Reporting Currency: ${currency} | Audit Window: Q1-Q4`,
    "| Quarter | Segment | Net Revenue / TVL | Gross Margin | NDR | Blended CAC | Monthly Churn | Execution Slippage |",
    "|---|---|---:|---:|---:|---:|---:|---:|",
  ];
  for (const q of ["Q1", "Q2", "Q3", "Q4"]) {
    for (const seg of regions) body.push(mkRow(q, seg));
  }

  return wrapPrompt(
    body,
    (idx) => mkRow(`M${(idx % 12) + 1}`, pick(regions)),
    [
      "Diagnose which segment drives the sharpest margin compression and retention decay across Q1-Q4.",
      "Calculate the implied CAC payback pressure and identify unsustainable acquisition channels.",
      "Recommend three concrete pricing, packaging, or fee-tier adjustments for the next quarter.",
      "Specify the top two leading indicators leadership should track weekly to verify recovery.",
    ]
  );
}

function genSqlTuning() {
  const db = pick(["PostgreSQL 15.6", "PostgreSQL 16.2", "MySQL 8.0.36"]);
  const tblA = pick(["ledger_entries", "order_events", "settlement_txs", "telemetry_spans"]);
  const tblB = pick(["accounts", "merchants", "wallets", "tenants"]);
  const rowsA = `${randomInt(85, 650)}M`;
  const rowsB = `${randomInt(2, 25)}M`;

  const body = [
    `Database Engine: ${db} | vCPU: ${pick([16, 32, 64])} | RAM: ${pick([64, 128, 256])}GB | IOPS Cap: ${randomInt(12000, 45000)}`,
    `Table ${tblA} (${rowsA} rows): (id BIGINT PK, ref_id UUID, owner_id BIGINT, status SMALLINT, amount NUMERIC(18,6), created_at TIMESTAMPTZ, payload JSONB)`,
    `Existing Indexes on ${tblA}: PRIMARY KEY (id), idx_owner_status (owner_id, status)`,
    `Table ${tblB} (${rowsB} rows): (id BIGINT PK, region VARCHAR(16), tier SMALLINT, updated_at TIMESTAMPTZ)`,
    `Slow Query (p99 = ${randomInt(4200, 18500)}ms, called ${randomInt(120, 600)}/min):`,
    `SELECT a.owner_id, b.region, COUNT(*), SUM(a.amount) FROM ${tblA} a JOIN ${tblB} b ON a.owner_id = b.id WHERE a.status IN (1, 2) AND a.created_at >= NOW() - INTERVAL '14 days' AND b.region = '${pick(["us-east", "eu-west", "ap-sg"])}' GROUP BY a.owner_id, b.region ORDER BY SUM(a.amount) DESC LIMIT 50;`,
    `EXPLAIN ANALYZE Highlights: Seq Scan on ${tblA} (actual time=12.4..${randomInt(4100, 16000)}ms rows=${randomInt(1200000, 9500000)}), Temp Disk Spill=${randomInt(250, 1800)}MB, Shared Buffers Hit=${randFloat(61, 88, 1)}%.`,
  ];

  const extraNotes = (idx) =>
    `Diagnostic Sample #${idx + 1}: worker_pid=${randomInt(1000, 9999)} wait_event=${pick(["IO:DataFileRead", "LWLock:BufferMapping", "CPU:HashAgg"])} temp_files=${randomInt(2, 18)} dirty_pages=${randomInt(400, 9000)} checkpoint_sync_ms=${randomInt(80, 1400)}.`;

  return wrapPrompt(body, extraNotes, [
    "Explain why the planner chose a Sequential Scan and spilled temp files to disk.",
    "Design the exact composite/partial index(es) and partitioning strategy for " + tblA + ".",
    "Rewrite the query or propose a pre-aggregated materialized view / summary table to cut p99 below 50ms.",
    "Recommend memory/planner parameter adjustments (work_mem, effective_cache_size, max_parallel_workers_per_gather).",
  ]);
}

function genProtocolRisk() {
  const proto = `${pick(["Aegis", "Helios", "Chronos", "Kinetix", "Solstice"])}-${pick(["Lend", "Perp", "Vault"])}`;
  const assets = sampleN(["WETH", "WBTC", "SOL", "ARB", "OP", "AVAX", "LINK"], 4);

  const body = [
    `Protocol: ${proto} | Chain: ${pick(["Ethereum Mainnet", "Arbitrum One", "Base", "Optimism"])} | Total TVL: ${randomInt(45, 420)}M`,
    "Risk Parameter Matrix:",
    "| Asset | Collateral Factor (LTV) | Liq Threshold | Liq Bonus | Oracle Heartbeat | 2% DEX Depth | Open Interest |",
    "|---|---:|---:|---:|---:|---:|---:|",
  ];
  for (const a of assets) {
    body.push(`| ${a} | ${randomInt(65, 85)}% | ${randomInt(75, 90)}% | ${randomInt(4, 12)}% | ${randomInt(60, 3600)}s | ${randFloat(1.2, 18.5, 1)}M | ${randomInt(8, 95)}M |`);
  }
  body.push(`Stress Scenario: ${randomInt(28, 45)}% spot drawdown over ${randomInt(12, 45)} minutes with L1 gas spiking to ${randomInt(150, 480)} gwei.`);

  const extraStress = (idx) =>
    `Whale Cohort #${idx + 1}: wallet=0x${randHex(4)}..${randHex(2)} asset=${pick(assets)} collateral=${randFloat(0.8, 12.5, 2)}M health_factor=${randFloat(1.01, 1.18, 2)} est_liq_slippage=${randFloat(1.5, 9.8, 2)}%.`;

  return wrapPrompt(body, extraStress, [
    "Identify which asset pool carries the highest bad-debt risk under the simulated drawdown and gas spike.",
    "Evaluate whether the current Liquidation Bonus and 2% DEX Depth can absorb cascading liquidations.",
    "Propose dynamic LTV caps, oracle staleness circuit-breakers, and borrow-cap adjustments.",
    "Outline an emergency governance/guardian response playbook for extreme volatility.",
  ]);
}

function genModularCodeAudit() {
  const lang = pick(["JavaScript", "Python", "Go"]);
  const svc = `${pick(["Token", "Rate", "Session", "Cache", "Queue"])}${pick(["Guard", "Broker", "Engine", "Relay"])}`;
  const port = randomInt(7000, 9999);
  const ttl = randomInt(15, 300);

  const jsMods = [
    `class ${svc}Limiter { constructor(limit=${randomInt(50, 500)}) { this.map = new Map(); this.limit = limit; } allow(k) { const v = (this.map.get(k) || 0) + 1; this.map.set(k, v); return v <= this.limit; } }`,
    `async function fetchWithRetry(url, tries=${randomInt(2, 5)}) { for (let i=0;i<tries;i++) { try { const r = await fetch(url); return await r.json(); } catch (e) { if (i===tries-1) throw e; } } }`,
    `const inflight = new Map(); async function dedupe(key, fn) { if (inflight.has(key)) return inflight.get(key); const p = fn(); inflight.set(key, p); return p; }`,
    `function verifySig(secret, body, sig) { const expected = crypto.createHmac("sha256", secret).update(body).digest("hex"); return expected === sig; }`,
  ];
  const pyMods = [
    `class ${svc}Cache:\n    def __init__(self, ttl=${ttl}):\n        self.store = {}\n        self.ttl = ttl\n    def get(self, k):\n        return self.store.get(k)\n    def set(self, k, v):\n        self.store[k] = (v, time.time() + self.ttl)`,
    `def process_batch(items, lock=threading.Lock()):\n    results = []\n    for item in items:\n        results.append(requests.post(f"http://127.0.0.1:${port}/run", json=item).json())\n    return results`,
    `def verify_hmac(secret: bytes, payload: bytes, sig: str) -> bool:\n    mac = hmac.new(secret, payload, hashlib.sha256).hexdigest()\n    return mac == sig`,
    `async def worker(q):\n    while True:\n        job = await q.get()\n        await handle(job)\n        q.task_done()`,
  ];
  const goMods = [
    `type ${svc}Store struct { mu sync.Mutex; data map[string]int }\nfunc (s *${svc}Store) Inc(k string) int { s.data[k]++; return s.data[k] }`,
    `func postWebhook(url string, body []byte) error { resp, err := http.Post(url, "application/json", bytes.NewReader(body)); if err != nil { return err }; return resp.Body.Close() }`,
    `func verifyToken(a, b string) bool { return a == b }`,
    `func spawnWorkers(jobs <-chan string) { for j := range jobs { go func() { process(j) }() } }`,
  ];

  const mods = lang === "JavaScript" ? jsMods : lang === "Python" ? pyMods : goMods;
  const chosen = sampleN(mods, randomInt(3, 4));
  const body = [
    `Language: ${lang} | Service: ${svc} | Listen Port: ${port} | Cache TTL: ${ttl}s`,
    "--- Extracted Production Modules ---",
    ...chosen,
  ];

  return wrapPrompt(
    body,
    (idx) => `Runtime Observation #${idx + 1}: goroutine/heap_growth=${randomInt(12, 180)}MB/hr, p99_lock_wait=${randomInt(15, 420)}ms, timeout_rate=${randFloat(0.4, 6.5, 2)}%.`,
    [
      "Identify all concurrency races, memory leaks, and timing-attack or security flaws in the modules above.",
      "Explain how each defect manifests under burst traffic or partial downstream failure.",
      "Provide concrete refactored code fixes for the two highest-severity bugs.",
      "Recommend automated tests (race detector, property tests, or load assertions) to prevent regressions.",
    ]
  );
}

function genArchitectureRfc() {
  const qps = randomInt(25000, 180000);
  const sla = pick(["99.95%", "99.99%", "99.995%"]);
  const budget = randomInt(18, 95);
  const regions = sampleN(["us-east-1", "eu-central-1", "ap-northeast-1", "us-west-2"], 3).join(", ");

  const body = [
    `Architecture RFC: Multi-Region Event & State Platform | Peak QPS: ${qps} | Target SLA: ${sla} | Monthly Infra Budget: ${budget}k | Regions: ${regions}`,
    `Data Volume: ${randomInt(15, 120)} TB hot state, ${randomInt(2, 14)} TB/day append-only telemetry, 90-day compliance retention.`,
    "Candidate Option A: Active-Active CockroachDB / Spanner-style distributed SQL + Kafka regional mirroring.",
    "Candidate Option B: Regional PostgreSQL shards (Citrix/Citus) + ClickHouse analytical sink + async CDC replication.",
    "Candidate Option C: DynamoDB Global Tables for hot KV state + S3/Iceberg + Trino for analytical queries.",
  ];

  const extraConstraint = (idx) =>
    `Stakeholder Constraint #${idx + 1}: team_size=${randomInt(4, 18)} engineers, max_rpo_sec=${pick([0, 5, 30])}, max_rto_min=${pick([1, 5, 15])}, cross_region_egress_cost=${randFloat(0.02, 0.09, 2)}/GB.`;

  return wrapPrompt(body, extraConstraint, [
    "Compare Options A, B, and C against the QPS, SLA, budget, and multi-region compliance constraints.",
    "Identify the biggest operational bottleneck or hidden cost in each candidate.",
    "Recommend a single winning architecture with a 3-phase migration roadmap.",
    "Specify the top three failure-mode drills (chaos tests) required before production cutover.",
  ]);
}

const LARGE_GENERATORS = [
  genIncidentLogs,
  genDataTableAnalysis,
  genSqlTuning,
  genProtocolRisk,
  genModularCodeAudit,
  genArchitectureRfc,
];

function generateLargePrompt() {
  const gen = pick(LARGE_GENERATORS);
  return gen();
}

const SMALL_TOPICS = [
  () => `Explain how ${pick(["B-tree", "LSM-tree", "Hash", "GIN"])} indexing in ${pick(["PostgreSQL", "MySQL", "RocksDB"])} handles ${randomInt(10, 95)}% write-heavy workloads, focusing on (1) lookup vs. write amplification and (2) compaction/vacuum overhead.`,
  () => `Compare ${pick(["TLS 1.3 0-RTT", "QUIC connection migration", "HTTP/3 stream multiplexing"])} against ${pick(["TLS 1.2", "TCP+HTTP/2"])} when packet loss hits ${randFloat(0.5, 4.5, 1)}%, covering latency and security trade-offs.`,
  () => `In a ${randomInt(3, 9)}-node ${pick(["Raft", "Paxos", "etcd"])} cluster with ${randomInt(15, 120)}ms RTT, explain (1) leader-election timeout tuning and (2) why split-brain is prevented during a network partition.`,
  () => `Analyze how ${pick(["token-bucket", "leaky-bucket", "sliding-window log"])} rate limiting at ${randomInt(1000, 50000)} RPS behaves under burst traffic, detailing memory footprint and Redis atomicity.`,
  () => `Explain why ${pick(["EIP-1559 base fee", "AMM constant-product slippage", "Chainlink TWAP heartbeat"])} matters when block gas spikes ${randomInt(2, 10)}x, covering user execution and MEV impact.`,
  () => `Describe how ${pick(["Kubernetes HPA", "Envoy circuit breaking", "Redis Cluster hash slots"])} prevents cascading overload when downstream p99 latency jumps from ${randomInt(15, 40)}ms to ${randomInt(400, 1500)}ms.`,
];

function generateSmallPrompt() {
  const core = pick(SMALL_TOPICS)();
  const style = pick([
    "Keep the explanation concise and technical.",
    "Provide a clear, two-part engineering answer.",
    "Summarize the key mechanisms in plain technical terms.",
    "Focus on practical production trade-offs.",
  ]);
  return `${core} ${style} /no_think`;
}

function pickRandomPrompt(isLarge) {
  return isLarge ? generateLargePrompt() : generateSmallPrompt();
}

const FOLLOW_UP_LARGE_QUESTIONS = [
  () => `Based strictly on the exact metrics and failure modes you just analyzed, quantify the sensitivity if peak load increases by ${randomInt(35, 90)}% and specify exact circuit-breaker thresholds.`,
  () => "Now provide the concrete production rollback checklist, canary abort conditions, and exact configuration diff needed to harden this system without downtime.",
  () => `Construct a concise 3-phase execution roadmap (0-24h, Week 1, Month 1) with measurable SLO targets (p99 <= ${randomInt(45, 180)}ms) and verification queries.`,
  () => "Identify the two most subtle second-order bottlenecks or race conditions in your proposed fix and show how to test them under chaos injection.",
  () => "Summarize the cost-vs-reliability trade-offs in a compact comparison table for engineering leadership, citing the specific numbers from the context.",
  () => `Design an automated alerting & self-healing runbook when error budget burn rate exceeds ${randomInt(5, 15)}x, detailing exact metric queries and escalation triggers.`,
];

const FOLLOW_UP_SMALL_QUESTIONS = [
  () => "Give a concrete production edge case where this mechanism degrades and how to tune its key parameter.",
  () => "Compare the latency and memory trade-offs of this approach against its main alternative in 3 bullet points.",
  () => "Provide a minimal checklist to verify this behavior in staging before production rollout.",
  () => "What single metric best signals saturation here, and what threshold should trigger backpressure?",
];

function generateFollowUpPrompts(count, isLarge) {
  if (!Number.isFinite(count) || count <= 0) return [];
  const pool = isLarge ? FOLLOW_UP_LARGE_QUESTIONS : FOLLOW_UP_SMALL_QUESTIONS;
  const picked = sampleN(pool, count);
  while (picked.length < count) picked.push(pick(pool));
  return picked.slice(0, count).map((fn) => `${fn()} /no_think`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toLocaleTimeString();
const nowDateTime = () => {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

function appendEventLog(filePath, line) {
  try {
    fs.appendFileSync(filePath, `[${nowDateTime()}] ${line}\n`, "utf8");
  } catch {}
}

function loadPoolState() {
  if (!fs.existsSync(STATE_FILE)) return {};
  try { return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")); } catch { return {}; }
}

let pendingPoolState = null;
let savePoolStateTimer = null;

function flushPoolStateSync() {
  if (savePoolStateTimer) {
    clearTimeout(savePoolStateTimer);
    savePoolStateTimer = null;
  }
  if (!pendingPoolState) return;
  const snapshot = pendingPoolState;
  pendingPoolState = null;
  try {
    const tmp = `${STATE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2), "utf8");
    fs.renameSync(tmp, STATE_FILE);
  } catch {}
}

function savePoolState(state, immediate = false) {
  pendingPoolState = state;
  if (immediate) {
    flushPoolStateSync();
    return;
  }
  if (!savePoolStateTimer) {
    savePoolStateTimer = setTimeout(flushPoolStateSync, 2_000);
  }
}

function parseFlopToRaw(val) {
  const [i, f = ""] = String(val).trim().split(".");
  return BigInt(i) * ONE_FLOP + BigInt(f.padEnd(18, "0").slice(0, 18));
}

function formatRawFlop(raw) {
  const whole = raw / ONE_FLOP;
  const frac = (raw % ONE_FLOP).toString().padStart(18, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

function parseVoucherOption(opt) {
  if (!opt || opt.isNone || opt.isEmpty) return 0;
  try {
    const inner = opt.unwrap ? opt.unwrap() : opt;
    const json = inner.toJSON ? inner.toJSON() : inner;
    const bal = json?.balance ?? inner?.balance?.toString?.();
    if (bal === undefined || bal === null) return 0;
    return Number(formatRawFlop(BigInt(String(bal))));
  } catch {
    return 0;
  }
}

function estimateChannelFeeFlop(multiplier) {
  const m = Number(multiplier);
  if (!Number.isFinite(m) || m <= 0) return 0;
  return m * BASE_CHANNEL_FEE_FLOP;
}

function formatEstimatedFee(multiplier) {
  const fee = estimateChannelFeeFlop(multiplier);
  return fee < 0.1 ? fee.toFixed(3) : fee.toFixed(2);
}

function parseProxyLine(raw) {
  const line = raw.trim();
  if (!line || line.startsWith("#")) return null;
  if (/^https?:\/\//i.test(line)) return line;
  const parts = line.split(":");
  if (parts.length === 4) {
    const [host, port, user, pass] = parts;
    return `http://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
  }
  if (parts.length === 2) {
    return `http://${parts[0]}:${parts[1]}`;
  }
  return null;
}

const proxyContext = new AsyncLocalStorage(); // { wid, proxyUrl, agent }
const FAUCET_HOST = (() => {
  try { return new URL(TESTNET.faucet).hostname.toLowerCase(); } catch { return "faucet.flop.network"; }
})();

function installProxyRouter() {
  const directDispatcher = getGlobalDispatcher();
  class ProxyRoutingDispatcher extends Dispatcher {
    dispatch(options, handler) {
      const store = proxyContext.getStore();
      if (store?.agent) {
        return store.agent.dispatch(options, handler);
      }
      let host = "";
      try { host = new URL(String(options.origin || "")).hostname.toLowerCase(); } catch {}
      if (host === FAUCET_HOST || host.endsWith(`.${FAUCET_HOST}`)) {
        const err = new Error(`[安全拦截] 禁止无代理直连水龙头 (${host})，防止串IP`);
        if (typeof handler?.onError === "function") {
          handler.onError(err);
          return false;
        }
        throw err;
      }
      return directDispatcher.dispatch(options, handler);
    }
    close() { return directDispatcher.close(); }
    destroy(err) { return directDispatcher.destroy(err); }
  }
  setGlobalDispatcher(new ProxyRoutingDispatcher());
}

function createSemaphore(limit) {
  let active = 0;
  const queue = [];
  const run = async (fn) => {
    if (active >= limit) {
      await new Promise((resolve) => queue.push(resolve));
    }
    active++;
    try {
      return await fn();
    } finally {
      active--;
      if (queue.length > 0) queue.shift()();
    }
  };
  run.getActive = () => active;
  run.getLimit = () => limit;
  return run;
}

const C = {
  reset: "\x1b[0m",
  dim: "\x1b[90m",
  red: "\x1b[31m",
  green: "\x1b[1;32m",
  yellow: "\x1b[1;33m",
  cyan: "\x1b[1;36m",
  brightOrange: "\x1b[38;5;214m",
  bold: "\x1b[1m",
};

function isNoiseLine(l) {
  return /API\/INIT:|RPC-CORE:|API-WS:|Failed WS Request:|#onProviderConnect|^\s+at\s+/.test(l);
}

function formatErr(e, depth = 0) {
  if (!e) return "";
  const rawMsg = e?.message || String(e);
  const msg = e?.code && !rawMsg.includes(String(e.code)) ? `[${e.code}] ${rawMsg}` : rawMsg;
  if (depth >= 3) return msg;
  const parts = [];
  if (Array.isArray(e?.errors) && e.errors.length > 0) {
    e.errors.forEach((sub, idx) => {
      const s = formatErr(sub, depth + 1);
      if (s) parts.push(`[${idx + 1}] ${s}`);
    });
  }
  if (e?.cause) {
    const c = formatErr(e.cause, depth + 1);
    if (c && !msg.includes(c)) parts.push(c);
  }
  if (parts.length === 0) return msg;
  const detail = parts.join(" ; ");
  return depth === 0 ? `${msg} | 原因: ${detail}` : `${msg} (${detail})`;
}

function colorizeLine(prefix, l) {
  if (/触发 429|推理失败|异常|代理检测失败|进程退出|24h上限|休息 /.test(l)) return `${C.red}${prefix} ${l}${C.reset}`;
  if (/★/.test(l) && /推理结算成功!|完成!/.test(l)) return `${C.bold}${C.brightOrange}${prefix} ${l}${C.reset}`;
  if (/☆/.test(l) && /选中矿工/.test(l)) return `${C.brightOrange}${prefix} ${l}${C.reset}`;
  if (/推理结算成功!|完成!|超时退款成功!|已导出对账单|扫描完成:/.test(l)) return `${C.green}${prefix} ${l}${C.reset}`;
  if (/领水成功!|代理连接成功!|启动方案B|推理网络已切换为/.test(l)) return `${C.cyan}${prefix} ${l}${C.reset}`;
  if (/选中矿工|换下一个号试探/.test(l)) return `${C.yellow}${prefix} ${l}${C.reset}`;
  if (/水龙头繁忙|队列允许|暂不出手|暂无可用|池空待命|错峰避让/.test(l)) return `${C.dim}${prefix} ${l}${C.reset}`;
  return `${prefix} ${l}`;
}

function strWidth(s) {
  const plain = String(s).replace(/\x1b\[[0-9;]*m/g, "");
  let w = 0;
  for (const ch of plain) {
    w += ch.codePointAt(0) > 0x7f ? 2 : 1;
  }
  return w;
}

function padCell(s, width) {
  const str = String(s);
  const diff = width - strWidth(str);
  return diff > 0 ? str + " ".repeat(diff) : str;
}

function truncateAnsi(str, maxCols) {
  if (maxCols <= 0) return "";
  let out = "";
  let width = 0;
  let i = 0;
  let hasAnsi = false;
  while (i < str.length) {
    if (str[i] === "\x1b" && str[i + 1] === "[") {
      const mEnd = str.indexOf("m", i + 2);
      if (mEnd !== -1) {
        out += str.slice(i, mEnd + 1);
        hasAnsi = true;
        i = mEnd + 1;
        continue;
      }
    }
    const cp = str.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    const chW = cp > 0x7f ? 2 : 1;
    if (width + chW > maxCols) break;
    out += ch;
    width += chW;
    i += ch.length;
  }
  return hasAnsi ? out + C.reset : out;
}

function fitCell(s, width) {
  return padCell(truncateAnsi(String(s), width), width);
}

async function lookupAccountWithStatus(address) {
  try {
    const res = await fetch(`${PICKER_BASE}/api/lookup?address=${address}`, { signal: AbortSignal.timeout(15_000) });
    if (res.ok) return { status: res.status, data: await res.json() };
    return { status: res.status, data: null };
  } catch {
    return { status: 0, data: null };
  }
}

async function lookupAccount(address) {
  return (await lookupAccountWithStatus(address)).data;
}

async function connectRpcWithTimeout(connectTimeoutMs = 25_000, rpcUrl = PRIMARY_PUBLIC_RPC, rpcCallTimeoutMs = 120_000) {
  const isPublicTarget = !rpcUrl || PUBLIC_RPC_ENDPOINTS.includes(rpcUrl);
  const candidates = isPublicTarget ? PUBLIC_RPC_ENDPOINTS : [rpcUrl];
  const perAttemptMs = candidates.length > 1 ? Math.max(12_000, Math.floor(connectTimeoutMs * 0.65)) : connectTimeoutMs;
  let lastErr = null;
  for (const url of candidates) {
    const provider = new WsProvider(url, 2_500, {}, rpcCallTimeoutMs);
    try { provider.on("error", () => {}); } catch {}
    let timer;
    let api = null;
    try {
      const connectPromise = (async () => {
        const created = await ApiPromise.create({ provider, noInitWarn: true });
        api = created;
        if (TESTNET.expectedGenesisHash && created.genesisHash.toHex().toLowerCase() !== TESTNET.expectedGenesisHash.toLowerCase()) {
          throw new Error(`创世哈希不匹配(${url})`);
        }
        const [fHash, bestHdr] = await Promise.all([
          created.rpc.chain.getFinalizedHead(),
          created.rpc.chain.getHeader(),
        ]);
        const finHdr = await created.rpc.chain.getHeader(fHash);
        const lag = Number(bestHdr.number.toString()) - Number(finHdr.number.toString());
        if (lag > 80) {
          throw new Error(`RPC节点确认块滞后(lag=${lag})`);
        }
        return created;
      })();
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`RPC连接超时(${Math.round(perAttemptMs / 1000)}s)`)), perAttemptMs);
      });
      return await Promise.race([connectPromise, timeoutPromise]);
    } catch (err) {
      lastErr = err;
      try {
        if (api) await api.disconnect();
        else await provider.disconnect();
      } catch {}
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error("RPC连接失败");
}

async function preflightMinerEndpoint(endpoint, timeoutMs = 4_000) {
  const base = String(endpoint || "").replace(/\/+$/, "");
  if (!base.startsWith("http")) return { ok: false, reason: "invalid_endpoint" };
  try {
    const resp = await fetch(`${base}/session/info`, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (resp.status === 401 || (resp.status >= 200 && resp.status < 300)) {
      return { ok: true, status: resp.status };
    }
    return { ok: false, status: resp.status, reason: `HTTP_${resp.status}` };
  } catch (e) {
    return { ok: false, reason: e?.name === "TimeoutError" ? "timeout" : (e?.message || "unreachable") };
  }
}

async function connectInferRpc(preferredRpc, connectTimeoutMs = 25_000) {
  if (preferredRpc && !PUBLIC_RPC_ENDPOINTS.includes(preferredRpc)) {
    try {
      return await connectRpcWithTimeout(Math.min(18_000, connectTimeoutMs), preferredRpc, 120_000);
    } catch {}
  }
  return await connectRpcWithTimeout(connectTimeoutMs, PRIMARY_PUBLIC_RPC, 120_000);
}

const IS_MASTER_PROCESS = process.env.FLOP_POOL_WORKER !== "1" && process.env.FLOP_POOL_INFER !== "1";
let sharedReadApi = null;
let sharedReadApiConnecting = null;

async function resetSharedReadApi(targetApi = null) {
  const api = targetApi || sharedReadApi;
  if (!api) return;
  if (sharedReadApi === api) sharedReadApi = null;
  try { await api.disconnect(); } catch {}
}

async function getSharedReadApi(connectTimeoutMs = 45_000) {
  if (sharedReadApi && sharedReadApi.isConnected) return sharedReadApi;
  if (sharedReadApiConnecting) return await sharedReadApiConnecting;
  sharedReadApiConnecting = (async () => {
    const api = await connectRpcWithTimeout(connectTimeoutMs, PRIMARY_PUBLIC_RPC, 120_000);
    try {
      api.on("disconnected", () => {
        if (sharedReadApi === api) sharedReadApi = null;
      });
      api.on("error", () => {});
    } catch {}
    sharedReadApi = api;
    return api;
  })();
  try {
    return await sharedReadApiConnecting;
  } finally {
    sharedReadApiConnecting = null;
  }
}

async function getOnChainFreeFlop(address) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const info = await lookupAccount(address);
    if (info?.flop?.free !== undefined) {
      return {
        free: Number(info.flop.free),
        reserved: Number(info.flop.reserved ?? 0),
        vouchers: Number(info?.vouchers?.agent ?? 0),
      };
    }
    if (attempt === 0) await sleep(2_000);
  }
  const api = IS_MASTER_PROCESS ? await getSharedReadApi(45_000) : await connectRpcWithTimeout(45_000);
  let qTimer;
  try {
    const queryPromise = (async () => {
      const hash = await api.rpc.chain.getFinalizedHead();
      const at = await api.at(hash);
      const [acct, voucherOpt] = await Promise.all([
        at.query.system.account(address),
        at.query.assets?.account ? at.query.assets.account(AGENT_VOUCHER_ASSET_ID, address).catch(() => null) : null,
      ]);
      return { acct, voucherOpt };
    })();
    const timeoutPromise = new Promise((_, reject) => {
      qTimer = setTimeout(() => reject(new Error("RPC查余额超时(45s)")), 45_000);
    });
    const { acct, voucherOpt } = await Promise.race([queryPromise, timeoutPromise]);
    return {
      free: Number(formatRawFlop(BigInt(acct.data.free.toString()))),
      reserved: Number(formatRawFlop(BigInt(acct.data.reserved.toString()))),
      vouchers: voucherOpt ? parseVoucherOption(voucherOpt) : null,
    };
  } catch (err) {
    if (IS_MASTER_PROCESS) await resetSharedReadApi(api);
    throw err;
  } finally {
    clearTimeout(qTimer);
    if (!IS_MASTER_PROCESS) {
      await api.disconnect().catch(() => {});
    }
  }
}

function ensureSdkPatched() {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const sdkDir = [
      path.join(here, "node_modules", "@flop-labs", "sdk", "dist", "compute-channel"),
      path.join(here, "..", "node_modules", "@flop-labs", "sdk", "dist", "compute-channel"),
    ].find((p) => fs.existsSync(path.join(p, "direct-session.js")));
    if (!sdkDir) return;
    const applyOne = (filePath, marker, replacements) => {
      if (!fs.existsSync(filePath)) return;
      const bakPath = `${filePath}.bak`;
      let raw = fs.readFileSync(filePath, "utf8");
      if (raw.includes(marker)) return;
      if (fs.existsSync(bakPath)) raw = fs.readFileSync(bakPath, "utf8");
      else fs.writeFileSync(bakPath, raw, "utf8");
      const content = raw.replace(/\r\n/g, "\n");
      if (replacements.some((r) => !content.includes(r.target))) return;
      let updated = content;
      for (const r of replacements) updated = updated.replace(r.target, () => r.replace);
      fs.writeFileSync(filePath, updated, "utf8");
    };
    applyOne(path.join(sdkDir, "direct-offers.js"), "flopPoolPatchV2", [
      {
        target: `    const [at, header] = await Promise.all([api.at(head), api.rpc.chain.getHeader(head)]);\n    const block = BigInt(header.number.toString());`,
        replace: `    /* flopPoolPatchV2 */\n    const [at, header, bestHeader] = await Promise.all([api.at(head), api.rpc.chain.getHeader(head), api.rpc.chain.getHeader()]);\n    const block = BigInt(header.number.toString());\n    const bestBlock = BigInt(bestHeader.number.toString());`,
      },
      {
        target: `        // A failed chain read cannot establish an unused nonce.\n        const used = await at.query.computeChannel.usedOfferNonces(miner, signed.offer.nonce);\n        if (used.isSome === false)\n            offers.push(signed);`,
        replace: `        if (signed.offer.expiry <= bestBlock + 2n)\n            continue;\n        // A failed chain read cannot establish an unused nonce.\n        const [used, usedBest] = await Promise.all([\n            at.query.computeChannel.usedOfferNonces(miner, signed.offer.nonce),\n            api.query.computeChannel.usedOfferNonces(miner, signed.offer.nonce),\n        ]);\n        if (used.isSome === false && usedBest.isSome === false)\n            offers.push(signed);`,
      },
    ]);
    applyOne(path.join(sdkDir, "direct-session.js"), "optimisticOpenV3", [
      {
        target: `    let channelId;\n    let expectedEnclave;\n    let ackDeadline;`,
        replace: `    let channelId;\n    let expectedEnclave;\n    let ackDeadline;\n    let optimisticOpen = false;\n    let optimisticOpenCause;\n    let optimisticOpenNeverAppeared = false;\n    const optimisticOpenV3 = true;`,
      },
      {
        target: `        let opened;\n        try {\n            opened = await rt.chain.openChannelWithOffer(open);\n        }\n        catch (cause) {\n            if (cause instanceof FinalizedTransactionError)\n                throw cause;\n            throw new DirectSessionError("offer open outcome unknown; reconcile this channel at finality before retrying", expectedId, { cause });\n        }\n        channelId = opened.channelId;\n        expectedEnclave = signed.offer.enclaveKey;`,
        replace: `        let opened;\n        try {\n            opened = await rt.chain.openChannelWithOffer(open);\n        }\n        catch (cause) {\n            if (cause instanceof FinalizedTransactionError)\n                throw cause;\n            const rawMsg = \`\${cause instanceof Error ? cause.message : String(cause)} \${cause?.cause instanceof Error ? cause.cause.message : String(cause?.cause || "")}\`;\n            const definiteRejection = cause?.status === "Invalid"\n                || /Tx failed:|1010:|Invalid Transaction|FundsUnavailable|Inability to pay|OfferNonceUsed|MinerCapacityFullyReserved|OfferExpired|OfferOpenFailed|BadProof|AncientBirthBlock|finalized_failed|Rejected/i.test(rawMsg);\n            if (definiteRejection) {\n                throw new DirectSessionError(\`offer open rejected before lock: \${rawMsg.trim()}\`, expectedId, { cause });\n            }\n            optimisticOpen = true;\n            optimisticOpenCause = cause;\n            channelId = expectedId;\n            expectedEnclave = signed.offer.enclaveKey;\n        }\n        if (!optimisticOpen) {\n            channelId = opened.channelId;\n            expectedEnclave = signed.offer.enclaveKey;\n        }`,
      },
      {
        target: `            agentKey: key.publicKey, escrow: options.maxFlop, maxTurns: 1,`,
        replace: `            agentKey: key.publicKey, escrow: options.maxFlop, maxTurns: Array.isArray(options.followUpPrompts) && options.followUpPrompts.length > 0 ? 1 + options.followUpPrompts.length : 1,`,
      },
      {
        target: `        let opened;\n        try {\n            opened = await rt.chain.forceOpen(open);\n        }\n        catch (cause) {\n            throw new DirectSessionError("open submission outcome unknown; retain the original intent and reconcile before retrying", preparedId, { cause });\n        }\n        if (options.onPrepared && !u8aEq(opened.channelId, preparedId)) {\n            throw new DirectSessionError("opened channel differs from the persisted intent", preparedId);\n        }\n        channelId = opened.channelId;\n        ackDeadline = opened.ackDeadline;`,
        replace: `        let opened;\n        try {\n            opened = await rt.chain.forceOpen(open);\n        }\n        catch (cause) {\n            const msg = cause instanceof Error ? cause.message : String(cause);\n            const definiteRejection = cause instanceof FinalizedTransactionError\n                || /Tx failed:|Invalid Transaction|FundsUnavailable|finalized_failed|Rejected/i.test(msg);\n            if (definiteRejection) {\n                throw new DirectSessionError("open submission rejected on chain", preparedId, { cause });\n            }\n            optimisticOpen = true;\n            optimisticOpenCause = cause;\n            channelId = preparedId;\n            ackDeadline = undefined;\n        }\n        if (!optimisticOpen) {\n            if (options.onPrepared && !u8aEq(opened.channelId, preparedId)) {\n                throw new DirectSessionError("opened channel differs from the persisted intent", preparedId);\n            }\n            channelId = opened.channelId;\n            ackDeadline = opened.ackDeadline;\n        }`,
      },
      {
        target: `            if (channel.state === "PendingAck" && ackDeadline !== undefined && block > ackDeadline) {\n                await recover("expire_force_open", "FORCE_OPEN_EXPIRED", () => rt.chain.expireForceOpen(channelId));\n                return;\n            }`,
        replace: `            if (channel.state === "PendingAck" && ackDeadline !== undefined && block > ackDeadline) {\n                await recover("expire_force_open", "FORCE_OPEN_EXPIRED", () => rt.chain.expireForceOpen(channelId));\n                return;\n            }\n            if (channel.state === "PendingAck" && ackDeadline === undefined) {\n                if (block > channel.openedAt + 20n) {\n                    await recover("expire_force_open", "FORCE_OPEN_EXPIRED", () => rt.chain.expireForceOpen(channelId));\n                    return;\n                }\n            }`,
      },
      {
        target: `        let opened;\n        let remainingBlocks;\n        for (;;) {\n            const { block, channel } = await rt.snapshot(channelId);\n            if (!channel)\n                throw new Error("opened channel missing from finalized state");\n            if (channel.state === "Open") {\n                opened = channel;\n                remainingBlocks = opened.openedAt + opened.maxDuration - block;\n                break;\n            }\n            if (channel.state !== "PendingAck")\n                throw new Error(\`unexpected channel state \${channel.state}\`);\n            if (ackDeadline !== undefined && block > ackDeadline) {\n                ackTimedOut = true;\n                throw new Error("miner acknowledgement timed out");\n            }\n            await rt.pause();\n        }`,
        replace: `        let opened;\n        let remainingBlocks;\n        let missingPolls = 0;\n        let pendingAckPolls = 0;\n        for (;;) {\n            const { block, channel } = await rt.snapshot(channelId);\n            if (!channel) {\n                if (optimisticOpen && missingPolls < 45) {\n                    missingPolls += 1;\n                    await rt.pause();\n                    continue;\n                }\n                if (optimisticOpen) {\n                    optimisticOpenNeverAppeared = true;\n                }\n                throw new Error("opened channel missing from finalized state");\n            }\n            if (channel.state === "Open") {\n                opened = channel;\n                remainingBlocks = opened.openedAt + opened.maxDuration - block;\n                break;\n            }\n            if (channel.state !== "PendingAck")\n                throw new Error(\`unexpected channel state \${channel.state}\`);\n            if (ackDeadline !== undefined && block > ackDeadline) {\n                ackTimedOut = true;\n                throw new Error("miner acknowledgement timed out");\n            }\n            if (ackDeadline === undefined) {\n                pendingAckPolls += 1;\n                if (pendingAckPolls >= 90) {\n                    ackTimedOut = true;\n                    throw new Error("miner acknowledgement timed out");\n                }\n            }\n            await rt.pause();\n        }`,
      },
      {
        target: `        const receipt = await session.chatTurn(request, turn => {\n            // The pallet rejects any settlement whose tariff exceeds escrow; refuse the turn before acking it.\n            if (forceSettlePayable(rt.basePerTurn, 1, turn.gN, opened.pricePerGn) > options.maxFlop)\n                throw new Error("turn tariff exceeds escrow");\n            if (rendered)\n                renderDirectChat(turn, request);\n        }, async (turn) => {\n            if (!options.onVerified)\n                return;\n            try {\n                await options.onVerified(turn, session.forceSettlement());\n            }\n            catch (error) {\n                persistenceFailed = true;\n                throw error;\n            }\n        });`,
        replace: `        const allReceipts = [];\n        const verifyTurn = (turnCount) => (turn) => {\n            if (forceSettlePayable(rt.basePerTurn, turnCount, session.aggregateGn() + turn.gN, opened.pricePerGn) > options.maxFlop)\n                throw new Error("turn tariff exceeds escrow");\n            if (rendered)\n                renderDirectChat(turn, request);\n        };\n        const persistTurn = async (turn) => {\n            if (!options.onVerified)\n                return;\n            try {\n                await options.onVerified(turn, session.forceSettlement());\n            }\n            catch (error) {\n                persistenceFailed = true;\n                throw error;\n            }\n        };\n        const receipt = await session.chatTurn(request, verifyTurn(1), persistTurn);\n        allReceipts.push(receipt);\n        let lastReceipt = receipt;\n        if (Array.isArray(options.followUpPrompts) && options.followUpPrompts.length > 0 && !options.chat) {\n            const historyMessages = [...(request.messages ?? [{ role: "user", content: options.prompt }])];\n            for (let tIdx = 0; tIdx < options.followUpPrompts.length; tIdx++) {\n                try {\n                    const prevReply = rendered\n                        ? renderDirectChat(lastReceipt, request).content\n                        : new TextDecoder().decode(decodeTextTurnOutput(lastReceipt.output));\n                    historyMessages.push({ role: "assistant", content: prevReply });\n                    historyMessages.push({ role: "user", content: String(options.followUpPrompts[tIdx]) });\n                    const nextReq = { ...request, messages: historyMessages };\n                    const nextReceipt = await session.chatTurn(nextReq, verifyTurn(allReceipts.length + 1), persistTurn);\n                    allReceipts.push(nextReceipt);\n                    lastReceipt = nextReceipt;\n                }\n                catch {\n                    break;\n                }\n            }\n        }`,
      },
      {
        target: `        return {\n            reply: rendered ? renderDirectChat(receipt, request).content : new TextDecoder().decode(decodeTextTurnOutput(receipt.output)), receipts: [receipt],\n            miner: options.miner, channelId, settlement, settleTx: settlement.txHash,\n        };`,
        replace: `        return {\n            reply: rendered ? renderDirectChat(lastReceipt, request).content : new TextDecoder().decode(decodeTextTurnOutput(lastReceipt.output)), receipts: allReceipts,\n            turnsCompleted: allReceipts.length,\n            miner: options.miner, channelId, settlement, settleTx: settlement.txHash,\n        };`,
      },
      {
        target: `        try {\n            if (session && session.turnsVerified() > 0) {`,
        replace: `        if (optimisticOpenNeverAppeared) {\n            throw failed("open submission outcome unknown; channel did not appear on finalized chain", optimisticOpenCause);\n        }\n        try {\n            if (session && session.turnsVerified() > 0) {`,
      },
    ]);
  } catch {}
}

// ==================== 主控模式：单进程异步代理池 + 统一推理 ====================
async function runMaster() {
  ensureSdkPatched();
  installProxyRouter();

  for (const fn of ["log", "warn", "error"]) {
    const orig = console[fn].bind(console);
    console[fn] = (...args) => {
      const text = args.map((a) => (typeof a === "string" ? a : "")).join(" ");
      if (isNoiseLine(text)) return;
      orig(...args);
    };
  }

  if (!fs.existsSync(PROXIES_FILE)) {
    console.error(`找不到 ${PROXIES_FILE}！请先在 proxies.txt 里填入代理 IP（每行一条）。`);
    process.exit(1);
  }

  const proxies = fs.readFileSync(PROXIES_FILE, "utf8")
    .split(/\r?\n/)
    .map(parseProxyLine)
    .filter(Boolean);

  if (proxies.length === 0) {
    console.error("proxies.txt 里没有识别到有效代理（支持 ip:port:user:pass 或 http://user:pass@ip:port）。");
    process.exit(1);
  }

  await cryptoWaitReady();
  const keyring = new Keyring({ type: "sr25519", ss58Format: FLOP_SS58_FORMAT });

  let mnemonics = [];
  if (fs.existsSync(WALLETS_FILE)) {
    mnemonics = fs.readFileSync(WALLETS_FILE, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/^["']|["']$/g, ""))
      .filter((l) => l && !l.startsWith("#"));
  }

  if (mnemonics.length < proxies.length) {
    const addCount = proxies.length - mnemonics.length;
    console.log(`wallets.txt 现有 ${mnemonics.length} 组助记词，少于 IP 数(${proxies.length})，自动补齐 ${addCount} 组新钱包...`);
    for (let i = 0; i < addCount; i++) {
      mnemonics.push(mnemonicGenerate(12));
    }
    fs.writeFileSync(WALLETS_FILE, mnemonics.join("\n") + "\n", "utf8");
  }

  const poolState = loadPoolState();
  const walletMap = new Map(); // walletIdx -> walletObj
  const poolWalletAddresses = new Set();
  const isSelfOrPoolMiner = (minerAddr) => Boolean(minerAddr && poolWalletAddresses.has(minerAddr));
  const addrToIdx = new Map();
  const walletPool = []; // walletIdx[] waiting to claim
  const inferenceQueue = []; // { walletIdx, readyAt }

  let wNum = 0;
  if (mnemonics.length >= 300) {
    console.log(`正在初始化 ${mnemonics.length} 组钱包密钥，请稍候...`);
  }
  for (const m of mnemonics) {
    const pair = keyring.addFromUri(m);
    if (addrToIdx.has(pair.address)) continue;
    wNum++;
    addrToIdx.set(pair.address, wNum);
    const saved = poolState[pair.address] || {};
    const wObj = {
      idx: wNum,
      mnemonic: m,
      address: pair.address,
      pair,
      status: "queued", // queued | claiming | funded | inferring | cooling | channel_locked
      readyAt: 0,
      assignedWid: null,
      voucher: Number(saved.voucher || 0),
      free: Number(saved.free || 0),
      reserved: Number(saved.reserved || 0),
      inferIsLarge: false,
    };
    const nowTs = Date.now();
    if (Number(saved.nextRunAt || 0) > nowTs) {
      wObj.status = "cooling";
      wObj.readyAt = Number(saved.nextRunAt);
    } else if (Number(saved.lastClaimAt || 0) + 24 * 3600 * 1000 > nowTs) {
      wObj.status = "funded";
      inferenceQueue.push({ walletIdx: wNum, readyAt: nowTs });
    } else {
      wObj.status = "queued";
      walletPool.push(wNum);
    }
    walletMap.set(wNum, wObj);
    poolWalletAddresses.add(wObj.address);
  }

  walletPool.sort((a, b) => {
    const va = Number(walletMap.get(a)?.voucher || 0) === 0 ? 0 : 1;
    const vb = Number(walletMap.get(b)?.voucher || 0) === 0 ? 0 : 1;
    return va !== vb ? va - vb : a - b;
  });

  const popNextWalletFromPool = () => {
    const newIdx = walletPool.findIndex((id) => Number(walletMap.get(id)?.voucher || 0) === 0);
    if (newIdx > 0) return walletPool.splice(newIdx, 1)[0];
    return walletPool.shift();
  };

  const syncWalletMetrics = (w, info, persist = true) => {
    if (!w || !info) return;
    if (info.free !== null && info.free !== undefined && !Number.isNaN(Number(info.free))) {
      w.free = Number(info.free);
    }
    if (info.reserved !== null && info.reserved !== undefined && !Number.isNaN(Number(info.reserved))) {
      w.reserved = Number(info.reserved);
    }
    if (info.vouchers !== null && info.vouchers !== undefined && !Number.isNaN(Number(info.vouchers))) {
      w.voucher = Number(info.vouchers);
    }
    poolState[w.address] = {
      ...(poolState[w.address] || {}),
      free: w.free,
      reserved: w.reserved,
      voucher: w.voucher,
    };
    if (persist) savePoolState(poolState);
  };

  const totalIps = proxies.length;
  const totalWallets = walletMap.size;

  const selfPath = fileURLToPath(import.meta.url);
  const workerStates = new Map();
  for (let i = 1; i <= totalIps; i++) {
    let hostIp = "-";
    try { hostIp = new URL(proxies[i - 1]).hostname; } catch {}
    workerStates.set(i, {
      wid: i,
      proxyUrl: proxies[i - 1],
      agent: null,
      exitIp: hostIp,
      currentWalletLabel: "-",
      ipStatus: "启动中",
      claimedToday: 0,
      consecutiveIpFails: 0,
      restingUntil: 0,
      restReason: "",
      lastInferAt: 0,
    });
  }

  let inferViaProxy = process.env.INFER_VIA_PROXY !== "0";
  const busyInferIps = new Set();
  const minerLocks = new Map(); // miner -> Set<walletIdx>
  let activeInferCount = 0;
  let activeLargeInferCount = 0;
  const recentInferOutcomes = []; // { ts, isTimeout }
  const getEffectiveLargeCap = () => {
    const cutoff = Date.now() - 30 * 60 * 1000;
    while (recentInferOutcomes.length > 0 && recentInferOutcomes[0].ts < cutoff) recentInferOutcomes.shift();
    if (recentInferOutcomes.length >= 6) {
      const timeouts = recentInferOutcomes.filter((x) => x.isTimeout).length;
      if (timeouts / recentInferOutcomes.length > 0.45) return 8;
    }
    return MAX_LARGE_IN_FLIGHT;
  };
  let voucherSyncRunning = false;
  let chainScanDone = false;
  let chainScanProgress = 0;

  const sysTotalMemGB = os.totalmem() / 1073741824;
  const sysCpuThreads = (typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus()?.length) || 4;
  let sysAvailMemMB = Math.round(
    (process.platform === "darwin"
      ? Math.max(os.freemem(), os.totalmem() * 0.45 - process.memoryUsage().rss)
      : os.freemem()) / (1024 * 1024)
  );

  const refreshAvailableMemory = () => {
    try {
      if (process.platform === "win32") {
        sysAvailMemMB = Math.round(os.freemem() / (1024 * 1024));
        return;
      }
      if (process.platform === "linux") {
        try {
          const meminfo = fs.readFileSync("/proc/meminfo", "utf8");
          const m = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB/m);
          if (m) {
            sysAvailMemMB = Math.round(Number(m[1]) / 1024);
            return;
          }
        } catch {}
        sysAvailMemMB = Math.round(os.freemem() / (1024 * 1024));
        return;
      }
      if (process.platform === "darwin") {
        execFile("vm_stat", { timeout: 2_000 }, (err, stdout) => {
          if (err || !stdout) {
            sysAvailMemMB = Math.round(
              Math.max(os.freemem(), os.totalmem() * 0.45 - process.memoryUsage().rss) / (1024 * 1024)
            );
            return;
          }
          const pageSizeMatch = stdout.match(/page size of (\d+) bytes/i);
          const pageSize = pageSizeMatch ? Number(pageSizeMatch[1]) : 4096;
          const grabPages = (label) => {
            const m = stdout.match(new RegExp(`${label}:\\s+(\\d+)\\.`, "i"));
            return m ? Number(m[1]) : 0;
          };
          const availPages =
            grabPages("Pages free") +
            grabPages("Pages inactive") +
            grabPages("Pages speculative") +
            grabPages("Pages purgeable");
          if (availPages > 0) {
            sysAvailMemMB = Math.round((availPages * pageSize) / (1024 * 1024));
          }
        });
        return;
      }
      sysAvailMemMB = Math.round(os.freemem() / (1024 * 1024));
    } catch {}
  };

  let manualInferCap = Number(process.env.MAX_INFER) > 0
    ? Math.max(2, Math.min(120, Math.floor(Number(process.env.MAX_INFER))))
    : null;

  const computeAutoInferCap = () => {
    const ramCap =
      sysTotalMemGB < 4.5 ? 5 :
      sysTotalMemGB < 6.5 ? 8 :
      sysTotalMemGB < 10.0 ? 12 :
      sysTotalMemGB < 18.0 ? 28 :
      sysTotalMemGB < 36.0 ? 48 :
      sysTotalMemGB < 60.0 ? 60 : 68;
    const cpuCap =
      sysCpuThreads <= 2 ? 6 :
      sysCpuThreads <= 4 ? 12 :
      sysCpuThreads <= 8 ? 20 :
      sysCpuThreads <= 12 ? 28 :
      sysCpuThreads <= 16 ? 36 :
      sysCpuThreads <= 32 ? 48 : 68;
    const ipCap = inferViaProxy
      ? (totalIps <= 12 ? Math.max(2, Math.min(6, totalIps)) : Math.min(72, Math.max(6, Math.floor(totalIps * 0.4))))
      : Math.min(16, Math.min(ramCap, cpuCap));
    return Math.max(2, Math.min(ramCap, cpuCap, ipCap));
  };

  const getInferConcurrencyState = () => {
    const hardIpMax = inferViaProxy ? Math.max(2, Math.min(120, totalIps)) : 24;
    const targetCap = Math.min(hardIpMax, manualInferCap ?? computeAutoInferCap());
    const reserveMB = sysTotalMemGB <= 8.5 ? 1024 : 1536;
    const extraAffordable = Math.max(0, Math.floor((sysAvailMemMB - reserveMB) / 135));
    const effectiveCap = Math.max(2, Math.min(targetCap, activeInferCount + extraAffordable));
    return {
      effectiveCap,
      targetCap,
      isMemThrottled: effectiveCap < targetCap,
      isManual: manualInferCap !== null,
    };
  };

  const maxClaimConcurrency = totalIps >= 500 ? 25 : totalIps >= 100 ? 20 : Math.max(1, totalIps);
  const claimGate = createSemaphore(maxClaimConcurrency);

  const startedAt = Date.now();
  const formatUptime = (ms) => {
    const totalSec = Math.max(0, Math.floor(ms / 1_000));
    const d = Math.floor(totalSec / 86_400);
    const h = Math.floor((totalSec % 86_400) / 3_600);
    const m = Math.floor((totalSec % 3_600) / 60);
    const s = totalSec % 60;
    if (d > 0) return `${d}d${h}h${m}m`;
    if (h > 0) return `${h}h${m}m`;
    return `${m}m${s}s`;
  };

  const goodNewsLogs = [];
  const allLogs = [];
  let logMode = 0; // 0: 左右分栏(默认), 1: 纯好消息, 2: 隐藏动态
  let ipDisplayMode = 0; // 0: 自动, 1: 隐藏出口IP(更紧凑), 2: 强制显示出口IP
  let leftWOffset = 0;
  const isRoutineLine = (l) => /水龙头繁忙|队列允许|暂不出手|暂无可用|池空待命|错峰避让/.test(l);
  const isGoodNewsLine = (l) => /领水成功!|选中矿工|推理结算成功!|推理失败|矿工降权|矿工拉黑|完成!|启动方案B|超时退款成功!|已导出对账单|推理网络已切换为|扫描完成:/.test(l);
  const isBlacklistOrDemoteLine = (l) => /拉黑\d+m|降权|惩罚分/.test(l);
  const pushLog = (coloredLine, rawLine = "") => {
    const onlyRightSide = isBlacklistOrDemoteLine(rawLine);
    if (!onlyRightSide) {
      allLogs.push(coloredLine);
      if (allLogs.length > 80) allLogs.shift();
    }
    if (isGoodNewsLine(rawLine)) {
      goodNewsLogs.push(coloredLine);
      if (goodNewsLogs.length > 120) goodNewsLogs.shift();
    }
  };

  let networkGasMultiplier = null; // number | null
  let highFeeCircuitUntil = 0;
  let highFeePausedLogged = false;
  let lastHighFeeLogAt = 0;
  const isHighFeePaused = (nowTs = Date.now()) =>
    (networkGasMultiplier !== null && networkGasMultiplier >= MAX_SAFE_FEE_MULTIPLIER) || highFeeCircuitUntil > nowTs;
  let gasRefreshing = false;
  let remoteLatestVersion = "";
  let remoteLatestNotes = "";
  let remoteLatestUrgency = "recommended";
  let lastNotifiedRemoteVersion = "";
  let versionChecking = false;
  const getUrgencyMeta = (urg) => (
    urg === "urgent"
      ? { color: C.red, badge: "紧急:建议立即重开", logTag: "紧急更新/建议立即关窗重开" }
      : urg === "optional"
        ? { color: C.cyan, badge: "可选:不用重开", logTag: "可选更新/无需专门重开" }
        : { color: C.yellow, badge: "建议抽空重开", logTag: "建议更新/抽空重开即可" }
  );

  const inferenceSuccessEvents = []; // { ts: number, isLarge: boolean }
  const inferenceFailEvents = []; // number[]
  const faucetSuccessEvents = []; // number[]
  let totalSmallSuccess = 0;
  let totalLargeSuccess = 0;
  let sessionSmallSuccess = 0;
  let sessionLargeSuccess = 0;
  try {
    if (fs.existsSync(INFERENCE_LOG_FILE)) {
      const lines = fs.readFileSync(INFERENCE_LOG_FILE, "utf8").split(/\r?\n/);
      for (const line of lines) {
        const m = line.match(/^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\].*消耗=([0-9.]+)\s*FLOP/);
        if (!m) continue;
        const ts = Date.parse(m[1].replace(" ", "T"));
        const amt = Number(m[2]);
        if (!Number.isFinite(amt)) continue;
        const isLarge = amt >= 3.5;
        if (isLarge) totalLargeSuccess++;
        else totalSmallSuccess++;
        if (Number.isFinite(ts)) inferenceSuccessEvents.push({ ts, isLarge });
      }
    }
  } catch {}

  const get24hSuccessCounts = (nowTs = Date.now()) => {
    const cutoff = nowTs - 24 * 3600 * 1000;
    let small = 0;
    let large = 0;
    for (const ev of inferenceSuccessEvents) {
      if (ev.ts >= cutoff) {
        if (ev.isLarge) large++;
        else small++;
      }
    }
    return { small, large };
  };

  const get1hEfficiencyStats = (nowTs = Date.now()) => {
    const cutoff1h = nowTs - 3600 * 1000;
    let small1h = 0;
    let large1h = 0;
    for (const ev of inferenceSuccessEvents) {
      if (ev.ts >= cutoff1h) {
        if (ev.isLarge) large1h++;
        else small1h++;
      }
    }
    while (inferenceFailEvents.length > 0 && inferenceFailEvents[0] < cutoff1h) {
      inferenceFailEvents.shift();
    }
    while (faucetSuccessEvents.length > 0 && faucetSuccessEvents[0] < cutoff1h) {
      faucetSuccessEvents.shift();
    }
    const fail1h = inferenceFailEvents.length;
    const faucet1h = faucetSuccessEvents.length;
    const total1h = small1h + large1h;
    const attempts1h = total1h + fail1h;
    const successRate1h = attempts1h > 0 ? Math.round((total1h / attempts1h) * 100) : null;
    const elapsedHours = (nowTs - startedAt) / 3600_000;
    const avgPerHour = elapsedHours >= (1 / 60) ? ((sessionSmallSuccess + sessionLargeSuccess) / elapsedHours).toFixed(1) : "--";
    return {
      small1h,
      large1h,
      total1h,
      fail1h,
      faucet1h,
      successRate1h,
      avgPerHour,
      sessionSmall: sessionSmallSuccess,
      sessionLarge: sessionLargeSuccess,
      sessionTotal: sessionSmallSuccess + sessionLargeSuccess,
    };
  };

  let getMinerPoolHealth = () => ({ smallAvail: 0, smallBlack: 0, largeAvail: 0, largeBlack: 0 });

  let renderTimer = null;
  const renderScreen = () => {
    renderTimer = null;
    const cols = process.stdout.columns || 115;
    const rows = process.stdout.rows || 36;

    let claimingCount = 0;
    let fundedCount = 0;
    let inferringCount = 0;
    let activeLargeInfers = 0;
    let lockedCount = 0;
    let doneCount = 0;
    let totalVouchers = 0;
    let freshZeroCount = 0;
    let claimedUninferredCount = 0;
    let bigAccountCount = 0;
    let bigWaitingCount = 0;
    for (const w of walletMap.values()) {
      const freeBal = Number(w.free || 0);
      const totalBal = freeBal + Number(w.reserved || 0);
      const vBal = Number(w.voucher || 0);
      if (w.status === "claiming") claimingCount++;
      else if (w.status === "funded") fundedCount++;
      else if (w.status === "inferring") {
        inferringCount++;
        if (w.inferIsLarge || freeBal >= 3.6) activeLargeInfers++;
      } else if (w.status === "channel_locked") lockedCount++;
      else if (w.status === "cooling") doneCount++;
      totalVouchers += vBal;

      if (vBal > 0 || totalBal >= 3.6) {
        bigAccountCount++;
        if (freeBal >= 3.6 && w.status === "funded") bigWaitingCount++;
      } else if (totalBal > 0.001) {
        claimedUninferredCount++;
      } else {
        freshZeroCount++;
      }
    }
    const activeSmallInfers = Math.max(0, activeInferCount - activeLargeInfers);
    const { effectiveCap, targetCap, isMemThrottled, isManual } = getInferConcurrencyState();

    let restingIps = 0;
    const nowTs = Date.now();
    for (const s of workerStates.values()) {
      if (s.restingUntil > nowTs) restingIps++;
    }
    const activeIps = totalIps - restingIps;

    const { small: okSmall24h, large: okLarge24h } = get24hSuccessCounts(nowTs);
    const feeStr = networkGasMultiplier === null ? "" : formatEstimatedFee(networkGasMultiplier);
    const gasStr = networkGasMultiplier === null
      ? `${C.dim}--${C.reset}`
      : networkGasMultiplier <= 1.5
        ? `${C.green}${networkGasMultiplier.toFixed(2)}x(低≈${feeStr}币)${C.reset}`
        : networkGasMultiplier <= 3.5
          ? `${C.yellow}${networkGasMultiplier.toFixed(2)}x(中≈${feeStr}币)${C.reset}`
          : `${C.red}${networkGasMultiplier.toFixed(2)}x(高≈${feeStr}币)${C.reset}`;

    const memMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
    const urgencyMeta = getUrgencyMeta(remoteLatestUrgency);
    const updateBadge = remoteLatestVersion && compareVersions(remoteLatestVersion, SCRIPT_VERSION) > 0
      ? ` ${urgencyMeta.color}【有新版 ${remoteLatestVersion} · ${urgencyMeta.badge}】${C.reset}${C.bold}`
      : "";
    const tableLines = [];
    tableLines.push(`${C.bold}==================== [${now()} | 已运行 ${formatUptime(nowTs - startedAt)}] 方案B · 动态钱包池 ${SCRIPT_VERSION}${updateBadge} (${totalIps} IP / ${totalWallets} 钱包) ====================${C.reset}`);
    tableLines.push(
      `池内待领: ${C.cyan}${walletPool.length}${C.reset} | ` +
      `领水中: ${C.yellow}${claimingCount}${C.reset} | ` +
      `待推理: ${C.yellow}${fundedCount}${C.reset} | ` +
      `正在推理: ${C.green}${activeInferCount}/${effectiveCap}${C.reset} | ` +
      `通道锁定: ${lockedCount > 0 ? C.red : C.dim}${lockedCount}${C.reset} | ` +
      `已完成: ${C.green}${doneCount}/${totalWallets}${C.reset} | ` +
      `Voucher: ${C.green}${totalVouchers.toFixed(1)}${C.reset} | ` +
      `24h成: ${C.green}小${okSmall24h}/大${okLarge24h}${C.reset} | ` +
      `总成: ${C.green}小${totalSmallSuccess}/大${totalLargeSuccess}${C.reset} | ` +
      `活跃IP: ${C.cyan}${activeIps}/${totalIps}${C.reset}` +
      (restingIps > 0 ? ` ${C.red}(休息${restingIps})${C.reset}` : "") +
      ` | 内存: ${C.dim}${memMb}MB${C.reset}` +
      ` | Gas: ${gasStr}` +
      ` | 推理: ${inferViaProxy ? `${C.cyan}代理${C.reset}` : `${C.dim}直连${C.reset}`}` +
      `  ${C.dim}(D日志 P代理 I视图 S导出)${C.reset}`
    );
    const scanLabel = chainScanDone ? "账号扫描" : `链上扫描(${chainScanProgress}/${totalWallets})`;
    const availGBStr = (sysAvailMemMB / 1024).toFixed(1);
    const inferModeTag = isMemThrottled
      ? `${C.yellow}内存保护 ${targetCap}->${effectiveCap} · 余${availGBStr}G${C.reset}`
      : isManual
        ? `${C.cyan}手动上限${targetCap} · 余${availGBStr}G${C.reset}`
        : `${C.green}智能适配 ${Math.round(sysTotalMemGB)}G/${sysCpuThreads}核 · 余${availGBStr}G${C.reset}`;
    tableLines.push(
      `${C.cyan}${scanLabel}${C.reset}: ` +
      `0水全新号 ${C.cyan}${freshZeroCount}${C.reset} | ` +
      `领水未推理 ${C.yellow}${claimedUninferredCount}${C.reset} | ` +
      `大号 ${C.green}${bigAccountCount}${C.reset}` +
      (bigWaitingCount > 0 ? `${C.green}(大单待推${bigWaitingCount})${C.reset}` : "") +
      `  |  正在推理: ${C.green}${activeInferCount}/${effectiveCap}${C.reset}(小${activeSmallInfers}/大${activeLargeInfers}) [${inferModeTag}] ${C.dim}(+/-调并发 A自动)${C.reset}`
    );

    const colorStatus = (s) => {
      let stStr = s.ipStatus || "-";
      if (s.restingUntil > nowTs) {
        const mins = Math.max(1, Math.ceil((s.restingUntil - nowTs) / 60_000));
        stStr = `休息中(${mins}m)`;
      }
      if (/成功|领水/.test(stStr)) stStr = `${C.cyan}${stStr}${C.reset}`;
      else if (/试探|查余额|发起/.test(stStr)) stStr = `${C.yellow}${stStr}${C.reset}`;
      else if (/休息|异常|失败|上限|429/.test(stStr)) stStr = `${C.red}${stStr}${C.reset}`;
      else if (/待命|重试|拥堵/.test(stStr)) stStr = `${C.dim}${stStr}${C.reset}`;

      const wStr = s.currentWalletLabel && s.currentWalletLabel !== "-"
        ? `${C.yellow}${s.currentWalletLabel}${C.reset}`
        : `${C.dim}-${C.reset}`;
      const cStr = s.claimedToday > 0 ? `${C.green}${s.claimedToday}${C.reset}` : "0";
      return { stStr, wStr, cStr };
    };

    const isLargeFleet = totalIps > 240;
    if (isLargeFleet) {
      let claimingIps = 0;
      let checkingIps = 0;
      let idleIps = 0;
      let errIps = 0;
      let startingIps = 0;
      let totalClaimedToday = 0;
      const activeWorkers = [];
      for (const s of workerStates.values()) {
        totalClaimedToday += s.claimedToday;
        const st = s.ipStatus || "";
        if (s.restingUntil > nowTs) continue;
        if (/发起领水|刚领/.test(st)) {
          claimingIps++;
          activeWorkers.push(s);
        } else if (/查余额|拥堵|排队/.test(st)) {
          checkingIps++;
          activeWorkers.push(s);
        } else if (/异常|失败|超时/.test(st)) {
          errIps++;
          activeWorkers.push(s);
        } else if (/启动中/.test(st)) {
          startingIps++;
        } else {
          idleIps++;
        }
      }
      if (ipDisplayMode % 2 === 0) {
        tableLines.push(
          `${C.cyan}IP大户看板${C.reset} (${totalIps} IP · 单进程模式) | ` +
          `并发槽: ${C.yellow}${claimGate.getActive()}/${maxClaimConcurrency}${C.reset} | ` +
          `今日总领水: ${C.green}${totalClaimedToday}${C.reset} | ` +
          `领水中: ${C.yellow}${claimingIps}${C.reset} | ` +
          `查余额/队列: ${checkingIps} | ` +
          `休息中: ${restingIps > 0 ? C.red : C.dim}${restingIps}${C.reset} | ` +
          `待命: ${C.green}${idleIps}${C.reset}` +
          (startingIps > 0 ? ` | 启动中: ${C.dim}${startingIps}${C.reset}` : "") +
          ` | 异常: ${errIps > 0 ? C.red : C.dim}${errIps}${C.reset}`
        );
        const eff = get1hEfficiencyStats(nowTs);
        const rateColor = eff.successRate1h === null ? C.dim : eff.successRate1h >= 80 ? C.green : eff.successRate1h >= 50 ? C.yellow : C.red;
        const rateText = eff.successRate1h === null ? "--" : `${eff.successRate1h}%`;
        tableLines.push(
          `${C.cyan}近1h效率${C.reset}: 推理 ${C.green}${eff.total1h}号${C.reset}(小${eff.small1h}/${C.brightOrange}大${eff.large1h}${C.reset}) | ` +
          `领水 ${C.cyan}${eff.faucet1h}号${C.reset} | ` +
          `成功率 ${rateColor}${rateText}${C.reset} | ` +
          `本次(${formatUptime(nowTs - startedAt)}): ${C.green}${eff.sessionTotal}号${C.reset}(小${eff.sessionSmall}/${C.brightOrange}大${eff.sessionLarge}${C.reset}) 均速${C.yellow}${eff.avgPerHour}号/h${C.reset}`
        );
        const mh = getMinerPoolHealth(nowTs);
        tableLines.push(
          `${C.cyan}矿工健康${C.reset}: 小单矿工 ${C.green}可用${mh.smallAvail}${C.reset}/${mh.smallBlack > 0 ? C.red : C.dim}拉黑${mh.smallBlack}${C.reset} | ` +
          `大单矿工 ${C.brightOrange}可用${mh.largeAvail}${C.reset}/${mh.largeBlack > 0 ? C.red : C.dim}拉黑${mh.largeBlack}${C.reset} | ` +
          `通道锁定 ${lockedCount > 0 ? C.red : C.dim}${lockedCount}${C.reset}  ${C.dim}(按 I 看IP明细)${C.reset}`
        );
        tableLines.push(`${C.bold}${"=".repeat(Math.min(cols - 1, 140))}${C.reset}`);
      } else {
        const maxRows = Math.min(18, Math.max(4, Math.floor(rows / 3)));
        const sortedActive = activeWorkers
          .slice()
          .sort((a, b) => (/发起领水/.test(b.ipStatus) ? 1 : 0) - (/发起领水/.test(a.ipStatus) ? 1 : 0))
          .slice(0, maxRows);
        tableLines.push(
          `${padCell("IP", 7)} | ${padCell("出口IP", 16)} | ${padCell("当前钱包", 10)} | ${padCell("IP状态", 24)} | 已领`
        );
        tableLines.push("--------+------------------+------------+--------------------------+------");
        for (const s of sortedActive) {
          const idStr = `IP${String(s.wid).padStart(totalIps >= 1000 ? 4 : 3, "0")}`;
          const { stStr, wStr, cStr } = colorStatus(s);
          tableLines.push(
            `${padCell(idStr, 7)} | ${padCell(s.exitIp || "-", 16)} | ${padCell(wStr, 10)} | ${padCell(stStr, 24)} | ${cStr}`
          );
        }
        tableLines.push(`${C.dim}... (共 ${totalIps} IP，仅展示活跃前 ${sortedActive.length} 条，按 I 键切回汇总看板)${C.reset}`);
        tableLines.push(`${C.bold}==========================================================================${C.reset}`);
      }
    } else {
      const idW = totalIps >= 100 ? 5 : 4;
      let wW = Math.max(4, String(totalWallets).length + 1);
      const ipW = 15;
      let stW = 13;
      const cW = 2;
      const maxCols = totalIps <= 16 ? 1 : Math.min(6, Math.ceil(totalIps / 12));
      const colWWithIp = idW + 1 + ipW + 1 + wW + 1 + stW + 1 + cW;
      const colWNoIp = idW + 1 + wW + 1 + stW + 1 + cW;

      let bestWithIp = 1;
      for (let n = maxCols; n >= 2; n--) {
        if (n * colWWithIp + (n - 1) * 3 <= cols - 1) {
          bestWithIp = n;
          break;
        }
      }
      let bestNoIp = 1;
      for (let n = maxCols; n >= 2; n--) {
        if (n * colWNoIp + (n - 1) * 3 <= cols - 1) {
          bestNoIp = n;
          break;
        }
      }

      let numCols = 1;
      let showIp = true;
      if (ipDisplayMode === 1 && bestNoIp >= 2) {
        numCols = bestNoIp;
        showIp = false;
      } else if (ipDisplayMode === 2 && bestWithIp >= 2) {
        numCols = bestWithIp;
        showIp = true;
      } else if (bestWithIp >= 2) {
        const rowsWithIp = Math.ceil(totalIps / bestWithIp) + 6;
        if (rows - rowsWithIp < 12 && bestNoIp > bestWithIp) {
          numCols = bestNoIp;
          showIp = false;
        } else {
          numCols = bestWithIp;
          showIp = true;
        }
      } else if (bestNoIp >= 2) {
        numCols = bestNoIp;
        showIp = false;
      }

      if (numCols === 1) {
        tableLines.push(
          `${padCell("IP", 6)} | ${padCell("出口IP", 16)} | ${padCell("当前钱包", 10)} | ${padCell("IP状态", 24)} | 已领`
        );
        tableLines.push("-------+------------------+------------+--------------------------+------");
        for (let i = 1; i <= totalIps; i++) {
          const s = workerStates.get(i);
          const idStr = `IP${String(i).padStart(2, "0")}`;
          const { stStr, wStr, cStr } = colorStatus(s);
          tableLines.push(
            `${padCell(idStr, 6)} | ${padCell(s.exitIp || "-", 16)} | ${padCell(wStr, 10)} | ${padCell(stStr, 24)} | ${cStr}`
          );
        }
        tableLines.push(`${C.bold}=========================================================================${C.reset}`);
      } else {
        if (numCols === 2 && showIp && cols >= 2 * (colWWithIp + 5) + 4) {
          stW = 16;
          wW = Math.max(6, wW);
        }
        const colW = showIp
          ? idW + 1 + ipW + 1 + wW + 1 + stW + 1 + cW
          : idW + 1 + wW + 1 + stW + 1 + cW;
        const perCol = Math.ceil(totalIps / numCols);

        const formatCol = (idx) => {
          if (idx > totalIps) return " ".repeat(colW);
          const s = workerStates.get(idx);
          const idStr = `IP${String(idx).padStart(2, "0")}`;
          const { stStr, wStr, cStr } = colorStatus(s);
          if (showIp) {
            return `${fitCell(idStr, idW)} ${fitCell(s.exitIp || "-", ipW)} ${fitCell(wStr, wW)} ${fitCell(stStr, stW)} ${fitCell(cStr, cW)}`;
          }
          return `${fitCell(idStr, idW)} ${fitCell(wStr, wW)} ${fitCell(stStr, stW)} ${fitCell(cStr, cW)}`;
        };

        const hdrCell = showIp
          ? `${fitCell("IP", idW)} ${fitCell("出口IP", ipW)} ${fitCell("号", wW)} ${fitCell("IP状态", stW)} ${fitCell("领", cW)}`
          : `${fitCell("IP", idW)} ${fitCell("号", wW)} ${fitCell("IP状态", stW)} ${fitCell("领", cW)}`;
        const ruleCell = "-".repeat(colW);

        tableLines.push(Array(numCols).fill(hdrCell).join(" | "));
        tableLines.push(Array(numCols).fill(ruleCell).join("-+-"));
        for (let r = 0; r < perCol; r++) {
          const rowCells = [];
          for (let c = 0; c < numCols; c++) {
            rowCells.push(formatCol(r + 1 + c * perCol));
          }
          tableLines.push(rowCells.join(" | "));
        }
        const totalTableW = numCols * colW + (numCols - 1) * 3;
        tableLines.push(`${C.bold}${"=".repeat(Math.min(cols - 1, totalTableW))}${C.reset}`);
      }
    }

    const logCapacity = Math.max(2, rows - tableLines.length - 3);
    const outLines = [...tableLines];
    const hasNewVersion = Boolean(remoteLatestVersion && compareVersions(remoteLatestVersion, SCRIPT_VERSION) > 0);
    const pinnedUpdateLine = hasNewVersion
      ? `${C.bold}${urgencyMeta.color}[★ 新版本 ${remoteLatestVersion} · ${urgencyMeta.badge}] ${remoteLatestNotes || "有可用更新，重启脚本即可拉取"}${C.reset}`
      : "";
    const goodNewsCap = pinnedUpdateLine ? Math.max(1, logCapacity - 1) : logCapacity;
    const goodNewsView = pinnedUpdateLine
      ? [pinnedUpdateLine, ...goodNewsLogs.slice(-goodNewsCap)]
      : goodNewsLogs.slice(-logCapacity);

    if (logMode === 2) {
      outLines.push(`${C.dim}--- 动态已隐藏 (按 D 键切换: 分栏 / 纯喜报 / 隐藏) ---${C.reset}`);
    } else if (logMode === 1) {
      outLines.push(`${C.green}--- 好消息喜报 (按 D 键切换: 隐藏 / 分栏) ---${C.reset}`);
      for (const l of goodNewsView) outLines.push(l);
    } else if (cols >= 110) {
      const defaultLeft = Math.min(84, Math.floor((cols - 5) * 0.45));
      const leftW = Math.max(36, Math.min(cols - 40, defaultLeft + leftWOffset));
      leftWOffset = leftW - defaultLeft;
      const rightW = Math.max(30, cols - leftW - 6);
      outLines.push(
        `${fitCell(`${C.dim}--- 实时动态 (←/→调宽 · D切换) ---${C.reset}`, leftW)}  |  ${C.green}--- 好消息喜报 (领水 / 推理 / 拿分) ---${C.reset}`
      );
      const leftSlice = allLogs.slice(-logCapacity);
      const rightSlice = goodNewsView;
      const rowCount = Math.max(leftSlice.length, rightSlice.length);
      for (let k = 0; k < rowCount; k++) {
        outLines.push(`${fitCell(leftSlice[k] || "", leftW)}  |  ${truncateAnsi(rightSlice[k] || "", rightW)}`);
      }
    } else {
      outLines.push(`${C.green}--- 好消息喜报 (按 D 键切换: 纯喜报 / 隐藏) ---${C.reset}`);
      for (const l of goodNewsView) outLines.push(l);
    }

    const maxLines = Math.max(1, rows - 1);
    const frame = outLines
      .slice(0, maxLines)
      .map((l) => truncateAnsi(l, cols - 1) + "\x1b[K")
      .join("\n");
    process.stdout.write("\x1b[H" + frame + "\x1b[J");
  };

  const scheduleRender = () => {
    if (!renderTimer) renderTimer = setTimeout(renderScreen, 250);
  };

  const onGasMultiplierUpdated = (fm) => {
    networkGasMultiplier = fm;
    const nowTs = Date.now();
    if (fm >= MAX_SAFE_FEE_MULTIPLIER) {
      if (!highFeePausedLogged || nowTs - lastHighFeeLogAt >= 60_000) {
        highFeePausedLogged = true;
        lastHighFeeLogAt = nowTs;
        pushLog(`${C.red}[${now()}] [高费率熔断] 链上费率乘数 ${fm.toFixed(2)}x 超过 ${MAX_SAFE_FEE_MULTIPLIER}x 安全上限(SDK硬顶50x)，暂停推理派单等待回落（异步领水继续）${C.reset}`, "高费率熔断");
      }
    } else if (highFeePausedLogged) {
      highFeeCircuitUntil = 0;
      highFeePausedLogged = false;
      lastHighFeeLogAt = 0;
      pushLog(`${C.green}[${now()}] [高费率恢复] 链上费率乘数已回落至 ${fm.toFixed(2)}x (<${MAX_SAFE_FEE_MULTIPLIER}x)，自动恢复推理派单！${C.reset}`, "高费率恢复");
      scheduleDispatchWithJitter();
    }
    scheduleRender();
  };

  async function refreshNetworkGas() {
    if (gasRefreshing) return;
    gasRefreshing = true;
    try {
      try {
        const sharedApi = await getSharedReadApi(20_000);
        const raw = await sharedApi.query.transactionPayment.nextFeeMultiplier();
        const fm = Number(raw.toString()) / 1e18;
        if (Number.isFinite(fm) && fm > 0) {
          onGasMultiplierUpdated(fm);
          return;
        }
      } catch {}
      let api = null;
      try {
        api = await connectRpcWithTimeout(20_000, TESTNET.rpc);
        const raw = await api.query.transactionPayment.nextFeeMultiplier();
        const fm = Number(raw.toString()) / 1e18;
        if (Number.isFinite(fm) && fm > 0) {
          onGasMultiplierUpdated(fm);
        }
      } catch {} finally {
        if (api) await api.disconnect().catch(() => {});
      }
    } finally {
      gasRefreshing = false;
    }
  }

  function compareVersions(a, b) {
    const pa = String(a || "").replace(/^v/i, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
    const pb = String(b || "").replace(/^v/i, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
      const diff = (pa[i] || 0) - (pb[i] || 0);
      if (diff !== 0) return diff;
    }
    return 0;
  }

  async function checkRemoteNewVersion() {
    if (versionChecking) return;
    versionChecking = true;
    try {
      for (const baseUrl of REMOTE_VERSION_URLS) {
        try {
          const sep = baseUrl.includes("?") ? "&" : "?";
          const resp = await fetch(`${baseUrl}${sep}t=${Date.now()}`, {
            signal: AbortSignal.timeout(8_000),
          });
          if (!resp.ok) continue;
          const json = await resp.json();
          const remoteVer = typeof json?.version === "string" ? json.version.trim() : "";
          if (!remoteVer) continue;
          if (compareVersions(remoteVer, SCRIPT_VERSION) > 0) {
            remoteLatestVersion = remoteVer;
            remoteLatestNotes = String(json?.notes || "").trim();
            const rawUrg = String(json?.urgency || "recommended").trim().toLowerCase();
            remoteLatestUrgency = (rawUrg === "urgent" || rawUrg === "optional" || rawUrg === "recommended") ? rawUrg : "recommended";
            if (lastNotifiedRemoteVersion !== remoteVer) {
              lastNotifiedRemoteVersion = remoteVer;
              const { color: urgColor, logTag: urgTag } = getUrgencyMeta(remoteLatestUrgency);
              const notePart = remoteLatestNotes ? `（${remoteLatestNotes}）` : "";
              pushLog(`${urgColor}[${now()}] [新版本][${urgTag}] 发现新版 ${remoteVer}${notePart}，关闭重开即可自动更新！${C.reset}`, "启动方案B");
            }
            scheduleRender();
          } else {
            remoteLatestVersion = "";
            remoteLatestUrgency = "recommended";
            scheduleRender();
          }
          return;
        } catch {}
      }
    } finally {
      versionChecking = false;
    }
  }

  const restoreTerminal = () => {
    flushPoolStateSync();
    if (process.stdout.isTTY) process.stdout.write("\x1b[?25h");
    if (process.stdin.isTTY) {
      try { process.stdin.setRawMode(false); } catch {}
    }
  };

  process.on("unhandledRejection", (err) => {
    const msg = `[${now()}] [守护] 拦截未处理异步异常: ${err?.message || err}`;
    pushLog(`${C.red}${msg}${C.reset}`);
    scheduleRender();
  });
  process.on("uncaughtException", (err) => {
    const msg = `[${now()}] [守护] 拦截未捕获异常: ${err?.message || err}`;
    pushLog(`${C.red}${msg}${C.reset}`);
    flushPoolStateSync();
    scheduleRender();
  });

  if (process.stdout.isTTY) {
    process.stdout.write("\x1b[?25l\x1b[2J\x1b[H");
    process.stdout.on("resize", () => {
      process.stdout.write("\x1b[2J\x1b[H");
      renderScreen();
    });
  }
  process.on("exit", restoreTerminal);
  process.on("SIGINT", () => { restoreTerminal(); process.exit(0); });
  process.on("SIGTERM", () => { restoreTerminal(); process.exit(0); });

  const exportStatsReport = () => {
    const wallets = Array.from(walletMap.values()).sort((a, b) => a.idx - b.idx);
    let queued = 0, claiming = 0, funded = 0, inferring = 0, locked = 0, cooling = 0;
    let sumFree = 0, sumVoucher = 0;
    let largeVoucherWallets = 0, smallVoucherWallets = 0, zeroVoucherWallets = 0;
    let freshZero = 0, claimedUninferred = 0, bigAcc = 0;
    for (const w of wallets) {
      if (w.status === "queued") queued++;
      else if (w.status === "claiming") claiming++;
      else if (w.status === "funded") funded++;
      else if (w.status === "inferring") inferring++;
      else if (w.status === "channel_locked") locked++;
      else if (w.status === "cooling") cooling++;
      const freeBal = Number(w.free || 0);
      const totalBal = freeBal + Number(w.reserved || 0);
      sumFree += freeBal;
      const v = Number(w.voucher || 0);
      sumVoucher += v;
      if (v >= 3.5) largeVoucherWallets++;
      else if (v > 0) smallVoucherWallets++;
      else zeroVoucherWallets++;
      if (v > 0 || totalBal >= 3.6) bigAcc++;
      else if (totalBal > 0.001) claimedUninferred++;
      else freshZero++;
    }

    const { small: okSmall24h, large: okLarge24h } = get24hSuccessCounts();
    const lines = [
      `FLOP 方案B ${SCRIPT_VERSION} · 收益对账单`,
      `导出时间: ${new Date().toLocaleString()}`,
      `汇总: 总钱包 ${totalWallets} | 池内待领 ${queued} | 领水中 ${claiming} | 待推理 ${funded} | 正在推理 ${inferring} | 通道锁定 ${locked} | 已完成 ${cooling}`,
      `账号分类扫描: 0水全新号 ${freshZero} 个 | 领水未推理 ${claimedUninferred} 个 | 大号(已解锁10水/大额) ${bigAcc} 个`,
      `总可用余额: ${sumFree.toFixed(4)} FLOP | 累计 Agent Voucher: ${sumVoucher.toFixed(1)}`,
      `24h推理成功: 小额 ${okSmall24h} 笔 / 大额 ${okLarge24h} 笔 | 本次启动成功: 小额 ${sessionSmallSuccess} 笔 / 大额 ${sessionLargeSuccess} 笔 | 历史总成功: 小额 ${totalSmallSuccess} 笔 / 大额 ${totalLargeSuccess} 笔`,
      `持分钱包分布: 大额号(>=3.5分) ${largeVoucherWallets} 个 | 小额号(0.1~3.4分) ${smallVoucherWallets} 个 | 0分号 ${zeroVoucherWallets} 个`,
      `================================================================================================================`,
      `编号   | 钱包地址                                         | 可用FLOP   | Voucher | 状态         | 最近完成时间`,
      `-------+--------------------------------------------------+------------+---------+--------------+------------------------`,
    ];

    const statusLabel = {
      queued: "待领水",
      claiming: "领水中",
      funded: "待推理",
      inferring: "推理中",
      channel_locked: "通道锁定",
      cooling: "已完成冷却",
    };

    for (const w of wallets) {
      const idCol = `#${w.idx}`.padEnd(6, " ");
      const addrCol = w.address.padEnd(48, " ");
      const freeCol = Number(w.free || 0).toFixed(4).padStart(10, " ");
      const vCol = Number(w.voucher || 0).toFixed(1).padStart(7, " ");
      const stCol = (statusLabel[w.status] || w.status).padEnd(10, " ");
      const doneCol = poolState[w.address]?.lastDoneAt || "-";
      lines.push(`${idCol} | ${addrCol} | ${freeCol} | ${vCol} | ${stCol} | ${doneCol}`);
    }

    fs.writeFileSync(STATS_FILE, lines.join("\n") + "\n", "utf8");
    const msg = `[${now()}] 已导出对账单 -> stats.txt (共 ${totalWallets} 个号 | 累计 Voucher: ${sumVoucher.toFixed(1)} | 锁定: ${locked})`;
    pushLog(colorizeLine("[导出]", msg), msg);
    renderScreen();
  };

  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (key) => {
      if (key === "\u0003") {
        restoreTerminal();
        process.exit(0);
      }
      if (key === "d" || key === "D") {
        logMode = (logMode + 1) % 3;
        renderScreen();
      } else if (key === "p" || key === "P") {
        inferViaProxy = !inferViaProxy;
        const msg = `[${now()}] 推理网络已切换为: ${inferViaProxy ? "代理推理(防女巫，优先休息IP)" : "主控直连推理"}`;
        pushLog(colorizeLine("[模式]", msg), msg);
        renderScreen();
      } else if (key === "i" || key === "I") {
        ipDisplayMode = (ipDisplayMode + 1) % 3;
        renderScreen();
      } else if (key === "s" || key === "S") {
        exportStatsReport();
      } else if (key === "+" || key === "=") {
        const hardMax = inferViaProxy ? Math.max(2, Math.min(120, totalIps)) : 24;
        manualInferCap = Math.min(hardMax, (manualInferCap ?? computeAutoInferCap()) + 2);
        const msg = `[${now()}] 推理并发上限已调高至: ${manualInferCap} (按 A 键恢复智能适配)`;
        pushLog(colorizeLine("[模式]", msg), msg);
        renderScreen();
      } else if (key === "-" || key === "_") {
        manualInferCap = Math.max(2, (manualInferCap ?? computeAutoInferCap()) - 2);
        const msg = `[${now()}] 推理并发上限已调低至: ${manualInferCap} (按 A 键恢复智能适配)`;
        pushLog(colorizeLine("[模式]", msg), msg);
        renderScreen();
      } else if (key === "a" || key === "A") {
        manualInferCap = null;
        const msg = `[${now()}] 推理并发已恢复为智能硬件适配 (当前目标 ${computeAutoInferCap()} 并发)`;
        pushLog(colorizeLine("[模式]", msg), msg);
        renderScreen();
      } else if (key === "\x1b[D" || key === "[") {
        leftWOffset -= 6;
        renderScreen();
      } else if (key === "\x1b[C" || key === "]") {
        leftWOffset += 6;
        renderScreen();
      }
    });
  }

  const recycleCoolingWallets = () => {
    const nowTs = Date.now();
    let moved = 0;
    for (const w of walletMap.values()) {
      if ((w.status === "cooling" || w.status === "channel_locked") && w.readyAt <= nowTs) {
        w.status = "queued";
        w.readyAt = 0;
        walletPool.push(w.idx);
        moved++;
      }
    }
    if (moved > 0) scheduleRender();
  };

  const masterLog = (msg, good = false) => {
    const timedMsg = `[${now()}] ${msg}`;
    const colored = colorizeLine("[推理池]", timedMsg);
    pushLog(colored, good ? timedMsg : "");
    scheduleRender();
  };

  function getWalletProxyIndices(walletIndex, totalProxies) {
    if (totalProxies <= 0) return [];
    const base = ((walletIndex % totalProxies) + totalProxies) % totalProxies;
    const step1 = Math.floor(totalProxies / 3);
    const step2 = Math.floor((2 * totalProxies) / 3);
    const candidates = [
      base,
      (base + step1) % totalProxies,
      (base + step2) % totalProxies,
    ];
    return [...new Set(candidates)];
  }

  const pickProxyForInference = (walletIndex) => {
    const nowTs = Date.now();
    const indices = getWalletProxyIndices(walletIndex, totalIps);
    for (const idx of indices) {
      const s = workerStates.get(idx + 1);
      if (!s || !s.proxyUrl || busyInferIps.has(s.wid) || /已退出/.test(s.ipStatus || "")) {
        continue;
      }
      const isRestingHealthy = s.restingUntil > nowTs && /24h|429|上限/i.test(s.restReason || "");
      const isActiveHealthy =
        s.restingUntil <= nowTs &&
        s.consecutiveIpFails === 0 &&
        !/异常|测速超时|休息|启动中/.test(s.ipStatus || "");
      if (isRestingHealthy || isActiveHealthy) {
        return s;
      }
    }
    return null;
  };

  const runProxiedInferenceInChild = (proxyUrl, payload, timeoutMs = 600_000) =>
    new Promise((resolve, reject) => {
      let settled = false;
      let errText = "";
      const isLarge = Number(payload?.spendFlop) >= 3.5;
      const startedAt = Date.now();
      let verified = false;
      let verifiedAt = 0;
      let inferAnchorAt = 0;
      let currentStage = "启动";
      let stageStartedAt = startedAt;
      const stageDurations = {};
      const child = spawn(process.execPath, ["--max-old-space-size=384", selfPath], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          FLOP_POOL_INFER: "1",
          PROXY_URL: proxyUrl,
          INFER_PAYLOAD: JSON.stringify(payload),
        },
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      });

      const stageSummary = () => {
        const curSec = Math.round((Date.now() - stageStartedAt) / 1000);
        const parts = Object.entries(stageDurations).map(([k, v]) => `${k}${v}s`);
        parts.push(`${currentStage}${curSec}s`);
        return `[阶段:${parts.join("→")}]`;
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        clearInterval(idleCheckTimer);
        try { child.kill(); } catch {}
        reject(new Error(`代理推理总超时(${Math.round(timeoutMs / 1000)}s) ${stageSummary()}`));
      }, timeoutMs);

      const idleCheckTimer = setInterval(() => {
        if (settled) return;
        const nowTs = Date.now();
        if (!verified) {
          if (currentStage === "启动" || currentStage === "预检矿工" || currentStage === "建连RPC" || currentStage === "准备会话") {
            if (nowTs - startedAt >= 120_000) {
              settled = true;
              clearTimeout(timer);
              clearInterval(idleCheckTimer);
              try { child.kill(); } catch {}
              reject(new Error(`建连/RPC超时(120s) ${stageSummary()}`));
            }
          } else if (inferAnchorAt > 0) {
            const preVerifyLimit = isLarge ? 480_000 : 240_000;
            if (nowTs - inferAnchorAt >= preVerifyLimit) {
              settled = true;
              clearTimeout(timer);
              clearInterval(idleCheckTimer);
              try { child.kill(); } catch {}
              reject(new Error(`推理未过onVerified超时(${Math.round(preVerifyLimit / 1000)}s) ${stageSummary()}`));
            }
          }
        } else {
          const postVerifyLimit = isLarge ? 660_000 : 540_000;
          if (nowTs - verifiedAt >= postVerifyLimit) {
            settled = true;
            clearTimeout(timer);
            clearInterval(idleCheckTimer);
            try { child.kill(); } catch {}
            reject(new Error(`结算(onVerified后)超时(${Math.round(postVerifyLimit / 1000)}s) ${stageSummary()}`));
          }
        }
      }, 5_000);

      child.stderr.on("data", (d) => {
        errText += d.toString("utf8");
        if (errText.length > 500) errText = errText.slice(-500);
      });

      child.on("message", (msg) => {
        if (settled || !msg) return;
        if (msg.type === "stage" && msg.stage) {
          const nowTs = Date.now();
          stageDurations[currentStage] = Math.round((nowTs - stageStartedAt) / 1000);
          currentStage = String(msg.stage);
          stageStartedAt = nowTs;
          if (msg.verified && !verified) {
            verified = true;
            verifiedAt = nowTs;
          } else if ((currentStage === "开通道" || currentStage === "开通道/推理" || currentStage === "推理") && !inferAnchorAt) {
            inferAnchorAt = nowTs;
          }
        } else if (msg.type === "infer_ok") {
          settled = true;
          clearTimeout(timer);
          clearInterval(idleCheckTimer);
          resolve({ channelId: msg.channelId });
        } else if (msg.type === "infer_err") {
          settled = true;
          clearTimeout(timer);
          clearInterval(idleCheckTimer);
          reject(new Error(`${msg.message || "代理推理失败"} ${stageSummary()}`));
        }
      });

      child.on("exit", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(idleCheckTimer);
        reject(new Error(`代理推理子进程退出(code=${code}) ${stageSummary()}${errText ? ": " + errText.trim().split(/\r?\n/).pop() : ""}`));
      });

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(idleCheckTimer);
        reject(err);
      });
    });

  const minerBusyUntil = new Map(); // miner -> timestamp
  const minerFailStats = new Map(); // miner -> { fails: number, lastFailAt: number, severeFails: number }
  const minerRecentStats = new Map(); // miner -> { history: Array<{ ts: number, ok: boolean, timeout: boolean }>, lastPaidAt: number }
  const isMinerBusy = (miner) => (minerBusyUntil.get(miner) || 0) > Date.now();
  const pushMinerRecentEvent = (miner, ok, timeout = false, recoveryFail = false) => {
    const nowTs = Date.now();
    const cur = minerRecentStats.get(miner) || { history: [], lastPaidAt: 0 };
    cur.history.push({ ts: nowTs, ok, timeout, recoveryFail });
    if (cur.history.length > 50) cur.history.shift();
    if (ok) cur.lastPaidAt = nowTs;
    minerRecentStats.set(miner, cur);
  };
  const getMinerRecentHealthBonus = (miner) => {
    const cur = minerRecentStats.get(miner);
    if (!cur || cur.history.length === 0) return 0;
    let delta = 0;
    if (cur.history.length >= 5) {
      const okCount = cur.history.filter((x) => x.ok).length;
      if (okCount / cur.history.length < 0.9) delta += 40;
    }
    const last10 = cur.history.slice(-10);
    const last2 = cur.history.slice(-2);
    if (last2.length >= 2 && last2.every((x) => x.timeout)) delta += 80;
    else if (last10.some((x) => x.timeout)) delta += 30;
    if (last10.some((x) => x.recoveryFail)) delta += 60;
    if (cur.lastPaidAt > 0 && Date.now() - cur.lastPaidAt <= 60 * 60 * 1000) delta -= 25;
    return delta;
  };
  const getMinerPenaltyScore = (miner) => {
    const recentBonus = getMinerRecentHealthBonus(miner);
    const st = minerFailStats.get(miner);
    if (!st) return recentBonus;
    const elapsedMin = (Date.now() - st.lastFailAt) / 60_000;
    if (elapsedMin >= 120) {
      minerFailStats.delete(miner);
      return recentBonus;
    }
    const decay = Math.floor(elapsedMin / 30);
    const activeFails = Math.max(0, st.fails - decay);
    const activeSevere = Math.max(0, st.severeFails - decay);
    return activeFails * 10 + activeSevere * 25 + recentBonus;
  };
  const recordMinerFailure = (miner, errText = "") => {
    const nowTs = Date.now();
    const prev = minerFailStats.get(miner) || { fails: 0, lastFailAt: nowTs, severeFails: 0 };
    if (/MinerCapacityFullyReserved|OfferNonceUsed/i.test(errText)) {
      minerBusyUntil.set(miner, nowTs + 15 * 60 * 1000);
      return { fails: prev.fails, severeFails: prev.severeFails, coolMin: 15, isCapacityConflict: true };
    }
    const isTimeoutErr = /timeout|timed out|超时/i.test(errText);
    const isRecoveryFail = /on-chain recovery failed/i.test(errText);
    pushMinerRecentEvent(miner, false, isTimeoutErr, isRecoveryFail);
    const recentHist = minerRecentStats.get(miner)?.history || [];
    const last2 = recentHist.slice(-2);
    const hasConsecutiveTimeouts = last2.length >= 2 && last2.every((x) => x.timeout);
    const isRefusal = /miner acknowledgement timed out|ack_timeout|expireForceOpen|refused|rejected|force_ack|no active calibration/i.test(errText);
    const busyUntil = minerBusyUntil.get(miner) || 0;
    const shouldReset = nowTs > busyUntil + 90 * 60 * 1000 && (nowTs - prev.lastFailAt) / 60_000 >= 90;
    const baseFails = shouldReset ? 0 : prev.fails;
    const baseSevere = shouldReset ? 0 : prev.severeFails;
    const isSevere = isRefusal || isRecoveryFail || /timeout|timed out|channel|unsettled|acknowledgement|402|403/i.test(errText);
    const fails = baseFails + 1;
    const severeFails = baseSevere + (isSevere ? 1 : 0);
    minerFailStats.set(miner, { fails, lastFailAt: nowTs, severeFails });
    let coolMin;
    if (fails >= 10) {
      coolMin = 24 * 60;
    } else if (isRefusal || fails >= 5) {
      coolMin = 6 * 60;
    } else if (isRecoveryFail || hasConsecutiveTimeouts) {
      coolMin = 120;
    } else {
      coolMin = Math.min(60, (isSevere ? 15 : 8) * Math.pow(2, Math.min(3, fails - 1)));
    }
    minerBusyUntil.set(miner, nowTs + coolMin * 60 * 1000);
    return { fails, severeFails, coolMin };
  };
  const recordMinerSuccess = (miner) => {
    pushMinerRecentEvent(miner, true, false);
    minerBusyUntil.set(miner, Math.max(minerBusyUntil.get(miner) || 0, Date.now() + 30_000));
    const st = minerFailStats.get(miner);
    if (!st) return;
    if (st.fails <= 1 && st.severeFails <= 1) {
      minerFailStats.delete(miner);
    } else {
      minerFailStats.set(miner, {
        fails: Math.max(0, st.fails - 1),
        lastFailAt: st.lastFailAt,
        severeFails: Math.max(0, st.severeFails - 1),
      });
    }
  };
  let customMinersCache = { at: 0, list: [] };
  let remoteCustomMinersCache = { at: 0, list: [] };
  let remoteCustomMinersRefreshing = false;
  let flopMeshCache = { at: 0, list: [] };
  let officialMinersCache = { at: 0, rpc: "", list: [] };

  getMinerPoolHealth = (nowTs = Date.now()) => {
    const byMiner = new Map();
    const lists = [
      officialMinersCache.list,
      flopMeshCache.list,
      loadCustomMiners(),
    ];
    for (const list of lists) {
      if (!Array.isArray(list)) continue;
      for (const m of list) {
        if (!m?.miner || m.ready === false || m.gasPaused === true || byMiner.has(m.miner)) continue;
        const minFlop = Number(m.minEscrowFlop ?? m.minFlop ?? m.min_flop ?? m.price ?? 0);
        const paramScore = getModelParamScore(m.model);
        byMiner.set(m.miner, { minFlop: Number.isFinite(minFlop) ? minFlop : 0, paramScore });
      }
    }
    let smallAvail = 0, smallBlack = 0, largeAvail = 0, largeBlack = 0;
    for (const [miner, info] of byMiner.entries()) {
      const isBlack = (minerBusyUntil.get(miner) || 0) > nowTs;
      if (info.paramScore < 14 && info.minFlop <= 0.99) {
        if (isBlack) smallBlack++;
        else smallAvail++;
      }
      if (info.paramScore >= 14 && info.minFlop <= 10) {
        if (isBlack) largeBlack++;
        else largeAvail++;
      }
    }
    return { smallAvail, smallBlack, largeAvail, largeBlack };
  };

  function parseCustomMinersText(text) {
    const list = [];
    for (const raw of String(text || "").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const parts = line.split(",").map((s) => s.trim());
      const [miner, endpoint, model, minFlopRaw, maxConcRaw, viaRaw, indexerRaw] = parts;
      const minFlop = Number(minFlopRaw);
      if (!miner || miner.length <= 20 || !endpoint || !endpoint.startsWith("http") || !model || !Number.isFinite(minFlop) || minFlop <= 0) {
        continue;
      }
      const maxConcurrency = Math.max(1, Math.min(MAX_MINER_CONCURRENCY, Number(maxConcRaw) || 2));
      const isMailboxOfferNode = /35-210-128-109\.sslip\.io/i.test(endpoint);
      const via = (viaRaw === "offer" || viaRaw === "force") ? viaRaw : (isMailboxOfferNode ? "offer" : "force");
      const indexerUrl = (indexerRaw && /^https?:\/\//i.test(indexerRaw))
        ? indexerRaw
        : (via === "offer" ? MAILBOX_INDEXER_URL : "");
      list.push({ miner, endpoint, model, minFlop, maxConcurrency, via, indexerUrl });
    }
    return list;
  }

  async function refreshRemoteCustomMiners() {
    if (remoteCustomMinersRefreshing) return remoteCustomMinersCache.list;
    remoteCustomMinersRefreshing = true;
    try {
      for (const baseUrl of REMOTE_CUSTOM_MINERS_URLS) {
        try {
          const sep = baseUrl.includes("?") ? "&" : "?";
          const resp = await fetch(`${baseUrl}${sep}t=${Date.now()}`, {
            signal: AbortSignal.timeout(10_000),
          });
          if (!resp.ok) continue;
          const txt = await resp.text();
          remoteCustomMinersCache = { at: Date.now(), list: parseCustomMinersText(txt) };
          return remoteCustomMinersCache.list;
        } catch {}
      }
      remoteCustomMinersCache = { ...remoteCustomMinersCache, at: Date.now() };
      return remoteCustomMinersCache.list;
    } finally {
      remoteCustomMinersRefreshing = false;
    }
  }

  function loadCustomMiners() {
    const t = Date.now();
    if (t - remoteCustomMinersCache.at >= 5 * 60 * 1000) {
      refreshRemoteCustomMiners().catch(() => {});
    }
    if (t - customMinersCache.at >= 10_000) {
      let localList = [];
      try {
        if (fs.existsSync(CUSTOM_MINERS_FILE)) {
          localList = parseCustomMinersText(fs.readFileSync(CUSTOM_MINERS_FILE, "utf8"));
        }
      } catch {}
      customMinersCache = { at: t, list: localList };
    }
    const merged = [];
    const seen = new Set();
    for (const item of [...customMinersCache.list, ...remoteCustomMinersCache.list]) {
      if (seen.has(item.miner)) continue;
      if (/legendbtc\.trade|pikachumania\.site|pawtraito\.online/i.test(item.endpoint)) continue;
      seen.add(item.miner);
      merged.push(item);
    }
    return merged;
  }

  async function fetchFlopMeshMiners() {
    const t = Date.now();
    if (t - flopMeshCache.at < 30_000) return flopMeshCache.list;
    try {
      const resp = await fetch(FLOPMESH_MINERS_URL, { signal: AbortSignal.timeout(12_000) });
      if (resp.ok) {
        const json = await resp.json();
        const data = Array.isArray(json?.data) ? json.data : [];
        flopMeshCache = { at: t, list: data };
        return data;
      }
    } catch {}
    return flopMeshCache.list;
  }

  const offerAvailabilityCache = new Map(); // miner -> { at, minEscrows }
  let cachedBestBlock = { at: 0, block: 0 };

  async function hasLiveFlopMeshOffer(miner, spendFlop, indexerUrl = FLOPMESH_INDEXER_URL) {
    const t = Date.now();
    const cacheKey = `${indexerUrl}|${miner}`;
    const cached = offerAvailabilityCache.get(cacheKey);
    if (cached && t - cached.at < 5_000) {
      return cached.minEscrows.some((v) => v <= spendFlop);
    }
    const minEscrows = [];
    try {
      const resp = await fetch(
        `${indexerUrl.replace(/\/+$/, "")}/api/session-offers?miner=${encodeURIComponent(miner)}&limit=8`,
        { signal: AbortSignal.timeout(8_000) }
      );
      if (resp.ok) {
        const json = await resp.json();
        const rawOffers = [];
        for (const row of json?.data || []) {
          const o = row?.offer;
          if (!o || o.forward) continue;
          const esc = Number(o.minEscrow) / 1e18;
          if (Number.isFinite(esc) && esc > 0) {
            rawOffers.push({ nonce: o.nonce, expiry: Number(o.expiry || 0), esc });
          }
        }
        if (rawOffers.length > 0) {
          let filtered = rawOffers;
          try {
            const sharedApi = await getSharedReadApi(10_000);
            let bestBlock = cachedBestBlock.block;
            if (Date.now() - cachedBestBlock.at >= 4_000) {
              const hdr = await sharedApi.rpc.chain.getHeader();
              bestBlock = Number(hdr.number.toString());
              cachedBestBlock = { at: Date.now(), block: bestBlock };
            }
            const candidates = rawOffers.filter((x) => !bestBlock || x.expiry > bestBlock + 4);
            const checks = await Promise.all(
              candidates.map((x) => sharedApi.query.computeChannel.usedOfferNonces(miner, x.nonce).catch(() => null))
            );
            filtered = candidates.filter((_, idx) => checks[idx] === null || checks[idx].isSome === false);
          } catch {}
          for (const x of filtered) minEscrows.push(x.esc);
        }
      }
    } catch {}
    offerAvailabilityCache.set(cacheKey, { at: t, minEscrows });
    return minEscrows.some((v) => v <= spendFlop);
  }

  async function fetchOfficialMinersList() {
    const t = Date.now();
    if (t - officialMinersCache.at < 10_000 && officialMinersCache.list.length > 0) {
      return officialMinersCache;
    }
    try {
      const resp = await fetch(`${PICKER_BASE}/api/miners`, { signal: AbortSignal.timeout(10_000) });
      if (resp.ok) {
        const json = await resp.json();
        const data = Array.isArray(json?.data) ? json.data : [];
        if (data.length > 0) {
          officialMinersCache = { at: t, rpc: String(json?.rpc || ""), list: data };
          return officialMinersCache;
        }
      }
    } catch {}
    return officialMinersCache;
  }

  function getModelParamScore(modelName) {
    const s = String(modelName || "").toLowerCase();
    if (/72b|70b/.test(s)) return 72;
    if (/32b|30b/.test(s)) return 32;
    if (/14b/.test(s)) return 14;
    if (/8b/.test(s)) return 8;
    if (/4b/.test(s)) return 4;
    if (/1\.7b|1\.5b/.test(s)) return 1.7;
    return 5;
  }

  const getMinerConcurrencyCap = () => 1;

  function isMinerCongested(m) {
    const availCap = m?.availableCapacity ?? m?.available_capacity ?? m?.capacity_free_slots;
    if (availCap !== undefined && availCap !== null && Number.isFinite(Number(availCap)) && Number(availCap) <= 0) return true;
    const reserved = Number(m?.reserved ?? 0);
    const maxCap = Number(m?.maxCapacity ?? m?.max_capacity ?? 0);
    if (Number.isFinite(maxCap) && maxCap > 0 && Number.isFinite(reserved) && reserved >= maxCap) return true;
    const waiting = Number(m?.waiting ?? 0);
    if (Number.isFinite(waiting) && waiting >= 3) return true;
    const active = Number(m?.activeSessions ?? m?.active_sessions ?? m?.occupancy ?? m?.in_progress ?? m?.inProgress ?? 0);
    const cap = Number(m?.maxSessions ?? m?.max_sessions ?? m?.maxConcurrency ?? 0);
    if (Number.isFinite(cap) && cap > 0 && Number.isFinite(active) && active >= cap) return true;
    if ((!Number.isFinite(cap) || cap <= 0) && Number.isFinite(active) && active >= 85) return true;
    return false;
  }

  async function pickFromOfficial(spendFlop) {
    const queryFlop = spendFlop < 3.5 ? Math.max(spendFlop, spendFlop >= 0.9 ? 0.9 : spendFlop) : spendFlop;
    const maxConc = getMinerConcurrencyCap();

    // 优先使用 /api/miners 全量在线矿工列表（14+ 台官方小单矿工），均匀分散负载
    const listCache = await fetchOfficialMinersList();
    if (listCache.list.length > 0) {
      const listCandidates = listCache.list
        .filter((m) =>
          m?.ready &&
          m?.miner &&
          m?.endpoint &&
          m?.model &&
          Number(m.minEscrowFlop) > 0 &&
          Number(m.minEscrowFlop) <= queryFlop &&
          (spendFlop >= 3.5 || Number(m.minEscrowFlop) <= 0.99) &&
          (spendFlop >= 3.5 ? getModelParamScore(m.model) >= 14 : getModelParamScore(m.model) < 14) &&
          !isMinerBusy(m.miner) &&
          !isSelfOrPoolMiner(m.miner) &&
          !isMinerCongested(m) &&
          (minerLocks.get(m.miner)?.size || 0) < getMinerConcurrencyCap(m.model)
        );
      const officialPool = listCandidates;
      officialPool.sort((a, b) =>
        (spendFlop >= 3.5 ? getModelParamScore(b.model) - getModelParamScore(a.model) : 0) ||
        (getMinerPenaltyScore(a.miner) - getMinerPenaltyScore(b.miner)) ||
        ((minerLocks.get(a.miner)?.size || 0) - (minerLocks.get(b.miner)?.size || 0)) ||
        ((Number(a.waiting || 0) * 3 + Number(a.inProgress ?? a.in_progress ?? 0)) -
         (Number(b.waiting || 0) * 3 + Number(b.inProgress ?? b.in_progress ?? 0)))
      );
      if (officialPool.length > 0) {
        const best = officialPool[0];
        return {
          pick: {
            miner: best.miner,
            endpoint: best.endpoint,
            model: best.model,
            rpc: listCache.rpc || TESTNET.rpc,
            in_progress: Number(best.inProgress ?? best.in_progress ?? 0),
            waiting: Number(best.waiting || 0),
            via: "force",
            source: "",
            maxConcurrency: getMinerConcurrencyCap(best.model),
            maxDurationSeconds: Number(best.maxDurationSeconds) || 1200,
          },
          model: best.model,
        };
      }
      return null;
    }

    // 兜底：若 /api/miners 暂不可用，回退到 4 模型 /pick 接口
    const models = spendFlop >= 3.5
      ? ["qwen/qwen3-32b-fp8", "qwen/qwen3-32b", "qwen/qwen3-14b"]
      : ["qwen/qwen3-4b", "qwen/qwen3-8b", "qwen/qwen3-1.7b"];
    const results = await Promise.allSettled(
      models.map(async (m) => {
        const resp = await fetch(`${PICKER_BASE}/pick?model=${encodeURIComponent(m)}&flop=${queryFlop}`, {
          signal: AbortSignal.timeout(12_000),
        });
        const pick = await resp.json();
        return { pick, model: pick?.model || m };
      })
    );
    const candidates = [];
    for (const r of results) {
      if (r.status !== "fulfilled") continue;
      const { pick, model } = r.value || {};
      if (!pick?.miner || !pick?.endpoint || !pick?.command) continue;
      if (Number(pick.min_escrow_flop || 0) > queryFlop) continue;
      if (spendFlop < 3.5 && getModelParamScore(model) >= 14) continue;
      if (spendFlop >= 3.5 && getModelParamScore(model) < 14) continue;
      if (isMinerBusy(pick.miner)) continue;
      if (isSelfOrPoolMiner(pick.miner)) continue;
      if ((minerLocks.get(pick.miner)?.size || 0) >= maxConc) continue;
      candidates.push({ pick, model });
    }
    if (candidates.length === 0) return null;
    const pickPool = candidates;
    pickPool.sort((a, b) =>
      (spendFlop >= 3.5 ? getModelParamScore(b.model) - getModelParamScore(a.model) : 0) ||
      (getMinerPenaltyScore(a.pick.miner) - getMinerPenaltyScore(b.pick.miner)) ||
      ((minerLocks.get(a.pick.miner)?.size || 0) - (minerLocks.get(b.pick.miner)?.size || 0)) ||
      (Number(a.pick.waiting || 0) - Number(b.pick.waiting || 0)) ||
      (Number(a.pick.in_progress || 0) - Number(b.pick.in_progress || 0))
    );
    const best = pickPool[0];
    return {
      pick: { ...best.pick, via: "force", source: "", maxConcurrency: getMinerConcurrencyCap(best.model), maxDurationSeconds: Number(best.pick.maxDurationSeconds) || 1200 },
      model: best.model,
    };
  }

  async function pickFromCustomMiners(spendFlop) {
    const customCandidates = loadCustomMiners()
      .filter((m) =>
        m.minFlop <= spendFlop &&
        (spendFlop >= 3.5 ? getModelParamScore(m.model) >= 14 : getModelParamScore(m.model) < 14) &&
        !isMinerBusy(m.miner) &&
        !isSelfOrPoolMiner(m.miner) &&
        !isMinerCongested(m) &&
        (minerLocks.get(m.miner)?.size || 0) < getMinerConcurrencyCap(m.model)
      )
      .sort((a, b) =>
        ((a.via === "offer" ? 0 : 1) - (b.via === "offer" ? 0 : 1)) ||
        (spendFlop >= 3.5 ? getModelParamScore(b.model) - getModelParamScore(a.model) : 0) ||
        (getMinerPenaltyScore(a.miner) - getMinerPenaltyScore(b.miner)) ||
        ((minerLocks.get(a.miner)?.size || 0) - (minerLocks.get(b.miner)?.size || 0))
      );
    for (const m of customCandidates) {
      const via = m.via || "force";
      const indexerUrl = m.indexerUrl || (via === "offer" ? MAILBOX_INDEXER_URL : "");
      if (via === "offer") {
        const hasOffer = await hasLiveFlopMeshOffer(m.miner, spendFlop, indexerUrl);
        if (!hasOffer) {
          minerBusyUntil.set(m.miner, Date.now() + 60 * 1000);
          continue;
        }
        offerAvailabilityCache.delete(`${indexerUrl}|${m.miner}`);
      }
      return {
        pick: {
          miner: m.miner,
          endpoint: m.endpoint,
          model: m.model,
          rpc: PRIMARY_PUBLIC_RPC,
          ...(indexerUrl ? { indexerUrl } : {}),
          via,
          source: "自定义矿工",
          maxConcurrency: getMinerConcurrencyCap(m.model),
        },
        model: m.model,
      };
    }
    return null;
  }

  async function pickFromFlopMesh(spendFlop) {
    const meshList = await fetchFlopMeshMiners();
    const rawMesh = meshList
      .filter((m) =>
        m?.ready &&
        !m?.gasPaused &&
        m?.miner &&
        m?.endpoint &&
        m?.model &&
        Number(m.capacity_free_slots ?? 1) > 0 &&
        Number(m.minEscrowFlop) > 0 &&
        Number(m.minEscrowFlop) <= spendFlop &&
        (spendFlop >= 3.5 || getModelParamScore(m.model) < 14) &&
        !isMinerBusy(m.miner) &&
        !isSelfOrPoolMiner(m.miner) &&
        !isMinerCongested(m) &&
        (minerLocks.get(m.miner)?.size || 0) < (m.offerOnly ? 1 : getMinerConcurrencyCap(m.model))
      );
    const meshCandidates = rawMesh
      .sort((a, b) =>
        (spendFlop >= 3.5 ? getModelParamScore(b.model) - getModelParamScore(a.model) : 0) ||
        (getMinerPenaltyScore(a.miner) - getMinerPenaltyScore(b.miner)) ||
        ((a.offerOnly ? 1 : 0) - (b.offerOnly ? 1 : 0)) ||
        (Number(a.in_progress || 0) - Number(b.in_progress || 0)) ||
        (Number(a.latencyMs || 9999) - Number(b.latencyMs || 9999))
      );
    for (const m of meshCandidates.slice(0, 8)) {
      if (m.offerOnly) {
        const hasOffer = await hasLiveFlopMeshOffer(m.miner, spendFlop);
        if (!hasOffer) {
          minerBusyUntil.set(m.miner, Date.now() + 60 * 1000);
          continue;
        }
        offerAvailabilityCache.delete(`${FLOPMESH_INDEXER_URL}|${m.miner}`);
      }
      return {
        pick: {
          miner: m.miner,
          endpoint: m.endpoint,
          model: m.model,
          rpc: PRIMARY_PUBLIC_RPC,
          indexerUrl: FLOPMESH_INDEXER_URL,
          via: m.offerOnly ? "offer" : "force",
          source: "FLOPMesh",
          maxConcurrency: m.offerOnly ? 1 : getMinerConcurrencyCap(m.model),
        },
        model: m.model,
      };
    }
    return null;
  }

  async function pickMinerForSpend(spendFlop, allowOfficialStarter = true) {
    if (spendFlop >= 3.5) {
      const [meshPick, officialPick] = await Promise.all([
        pickFromFlopMesh(spendFlop),
        pickFromOfficial(spendFlop),
      ]);
      const candidates = [meshPick, officialPick].filter(Boolean);
      if (candidates.length === 0) return null;
      candidates.sort((a, b) =>
        (getModelParamScore(b.model) - getModelParamScore(a.model)) ||
        (getMinerPenaltyScore(a.pick.miner) - getMinerPenaltyScore(b.pick.miner))
      );
      return candidates[0];
    }
    if (allowOfficialStarter) {
      const targetOfficialFlop = Math.max(0.8, Math.min(0.9, spendFlop));
      const official = await pickFromOfficial(targetOfficialFlop);
      if (official) official.pick.overrideSpendFlop = targetOfficialFlop;
      if (official && Number(official.pick.waiting || 0) <= 1 && Number(official.pick.in_progress || 0) <= 55) {
        return official;
      }
      return (await pickFromFlopMesh(spendFlop))
        || official
        || (await pickFromCustomMiners(spendFlop));
    }
    return (await pickFromFlopMesh(spendFlop))
      || (spendFlop >= 0.8 ? await pickFromOfficial(spendFlop) : null)
      || (await pickFromCustomMiners(spendFlop));
  }

  const minerPickGate = createSemaphore(1);
  const rpcBalanceGate = createSemaphore(12);
  let lastHighGasDeferNoticeAt = 0;
  let highGasDeferredCount = 0;

  async function runInferenceTask(walletIdx, preReservedLarge = false) {
    let tierTag = "";
    const w = walletMap.get(walletIdx);
    if (!w) {
      if (preReservedLarge) activeLargeInferCount = Math.max(0, activeLargeInferCount - 1);
      return;
    }
    w.status = "inferring";
    w.inferIsLarge = preReservedLarge || Number(w.free || 0) >= 3.6;
    activeInferCount++;
    scheduleRender();
    const tag = `[号#${w.idx}]`;
    let acquiredLargeSlot = preReservedLarge;
    let acquiredMiner = null;
    let acquiredProxyWid = null;
    let proxyTag = "";

    try {
      const status = await rpcBalanceGate(() => getOnChainFreeFlop(w.address));
      syncWalletMetrics(w, status, true);
      w.inferIsLarge = status.free >= 3.6;
      scheduleRender();

      if (status.free < MIN_INFER_FLOP) {
        if (status.reserved >= 0.4 || (status.free > 0.001 && status.free < 0.4 && status.vouchers === 0)) {
          w.status = "channel_locked";
          w.readyAt = Date.now() + 12 * 60 * 1000;
        } else {
          const nextRunAt = Date.now() + (24 * 3600 + 300) * 1000;
          w.status = "cooling";
          w.readyAt = nextRunAt;
          poolState[w.address] = { ...(poolState[w.address] || {}), nextRunAt };
          savePoolState(poolState);
        }
        scheduleRender();
        return;
      }

      const isEstablishedLargeAccount =
        Number(w.voucher || 0) > 0 ||
        Number(status.vouchers || 0) > 0 ||
        Boolean(poolState[w.address]?.lastDoneAt);

      if (isEstablishedLargeAccount && status.free < 3.6) {
        const nextRunAt = Date.now() + (24 * 3600 + 300) * 1000;
        w.status = "cooling";
        w.readyAt = nextRunAt;
        poolState[w.address] = { ...(poolState[w.address] || {}), nextRunAt, free: w.free, voucher: w.voucher };
        savePoolState(poolState);
        masterLog(`${tag} 已是大号且可用余额 ${status.free} FLOP (<3.6)，跳过小单推理，转入冷却`);
        scheduleRender();
        return;
      }

      const gasM = Number(networkGasMultiplier || 3.0);
      const estFee = estimateChannelFeeFlop(gasM);
      const baseSmallReserve = 0.04;
      const baseLargeReserve = 0.12;
      const smallReserve = Math.min(0.35, Math.max(baseSmallReserve, Number((estFee * 1.45 + 0.01).toFixed(3))));
      const largeReserve = Math.max(baseLargeReserve, Number((estFee * 1.8 + 0.02).toFixed(3)));
      const maxSmallSpend = status.free >= Number((0.98 + smallReserve).toFixed(4)) ? 0.98 : 0.9;
      const rawSmallSpend = (gasM <= 1.1 && status.free >= 0.94 && status.free < Number((0.9 + smallReserve).toFixed(4)))
        ? 0.9
        : Math.max(0.5, Math.min(maxSmallSpend, Math.floor((status.free - smallReserve + 1e-9) * 100) / 100));
      const canHitOfficialStarter = status.free < 3.6 && rawSmallSpend >= 0.8;
      const baseSpendFlop = status.free >= 3.6
        ? Math.min(LARGE_ESCROW_FLOP, Math.floor((status.free - largeReserve + 1e-9) * 10) / 10)
        : rawSmallSpend;

      if (baseSpendFlop < 3.5 && acquiredLargeSlot) {
        activeLargeInferCount = Math.max(0, activeLargeInferCount - 1);
        acquiredLargeSlot = false;
      }

      if (isHighFeePaused()) {
        w.status = "funded";
        inferenceQueue.push({ walletIdx: w.idx, readyAt: Date.now() + 45_000 });
        return;
      }

      const alloc = await minerPickGate(async () => {
        if (baseSpendFlop >= 3.5 && !acquiredLargeSlot && activeLargeInferCount >= getEffectiveLargeCap()) {
          return { reason: "large_cap_full" };
        }
        const picked = await pickMinerForSpend(baseSpendFlop, canHitOfficialStarter);
        if (!picked) return { reason: "no_miner" };
        const { pick, model } = picked;
        if (pick.miner === w.address || isSelfOrPoolMiner(pick.miner)) return { reason: "no_miner" };
        const maxConc = pick.maxConcurrency || getMinerConcurrencyCap(model);
        const mSet = minerLocks.get(pick.miner) || new Set();
        if (mSet.size >= maxConc) return { reason: "miner_full", pick, maxConc };
        const proxyState = inferViaProxy ? pickProxyForInference(Math.max(0, Number(w.idx || 1) - 1)) : null;
        if (inferViaProxy && !proxyState) return { reason: "no_proxy" };
        mSet.add(w.idx);
        minerLocks.set(pick.miner, mSet);
        acquiredMiner = pick.miner;
        if (baseSpendFlop >= 3.5 && !acquiredLargeSlot) {
          activeLargeInferCount++;
          acquiredLargeSlot = true;
        }
        if (proxyState) {
          busyInferIps.add(proxyState.wid);
          acquiredProxyWid = proxyState.wid;
          proxyState.lastInferAt = Date.now();
          proxyTag = `[借IP${String(proxyState.wid).padStart(2, "0")}]`;
        }
        return { reason: "ok", pick, model, proxyState };
      });

      if (alloc.reason === "large_cap_full") {
        w.status = "funded";
        inferenceQueue.push({ walletIdx: w.idx, readyAt: Date.now() + 30_000 });
        masterLog(`${tag} 在途大单已达硬上限(${activeLargeInferCount}/${getEffectiveLargeCap()})，错峰 30s 优先让路小单`);
        return;
      }
      if (alloc.reason === "no_miner") {
        const hasMatchingCustomFloor = status.free < 3.6 && loadCustomMiners().some((m) => m.minFlop <= baseSpendFlop && getModelParamScore(m.model) < 14);
        if (hasMatchingCustomFloor) {
          w.status = "funded";
          inferenceQueue.push({ walletIdx: w.idx, readyAt: Date.now() + 45_000 + Math.floor(Math.random() * 15_000) });
          return;
        }
        if (gasM > 3.5 && status.free < 3.6 && baseSpendFlop < 0.9) {
          const silentWaitMs = 5 * 60 * 1000 + Math.floor(Math.random() * 15_000);
          w.status = "funded";
          inferenceQueue.push({ walletIdx: w.idx, readyAt: Date.now() + silentWaitMs });
          highGasDeferredCount++;
          if (Date.now() - lastHighGasDeferNoticeAt >= 60_000) {
            lastHighGasDeferNoticeAt = Date.now();
            const cnt = highGasDeferredCount;
            highGasDeferredCount = 0;
            masterLog(`高Gas(${gasM.toFixed(1)}x)期共 ${cnt} 个 <0.9 FLOP 小号已静默让路 5m，优先释放槽位给大单`);
          }
          return;
        }
        w.status = "funded";
        inferenceQueue.push({ walletIdx: w.idx, readyAt: Date.now() + 30_000 });
        masterLog(`${tag} 暂无可用 ${baseSpendFlop} FLOP 矿工名额${!canHitOfficialStarter && status.free < 3.6 ? ` (当前Gas ${gasM.toFixed(1)}x，暂不强冲0.9官方单)` : ""}，30s 后复查`);
        return;
      }
      if (alloc.reason === "no_proxy") {
        w.status = "funded";
        inferenceQueue.push({ walletIdx: w.idx, readyAt: Date.now() + 30_000 });
        masterLog(`${tag} 专属代理IP均忙碌或不可用，30s 后重试推理（不直连）`);
        return;
      }
      if (alloc.reason === "miner_full") {
        w.status = "funded";
        inferenceQueue.push({ walletIdx: w.idx, readyAt: Date.now() + 30_000 });
        masterLog(`${tag} 矿工 ${alloc.pick.miner.slice(0, 10)}... 满${alloc.maxConc}并发，错峰避让 30s`);
        return;
      }
      const { pick, model, proxyState } = alloc;
      const spendFlop = pick.overrideSpendFlop || baseSpendFlop;

      const maxTokens = spendFlop >= 3.5 ? LARGE_MAX_TOKENS : 128;
      const prompt = pickRandomPrompt(spendFlop >= 3.5);

      const isLargeOrder = spendFlop >= 3.5;
      const turnCount = isLargeOrder ? LARGE_MULTI_TURNS : SMALL_MULTI_TURNS;
      const followUpPrompts = generateFollowUpPrompts(turnCount - 1, isLargeOrder);

      const srcTag = pick.source ? `[${pick.source}]` : "";
      tierTag = isLargeOrder ? "[大单]" : "";
      const selectTag = isLargeOrder ? " ☆" : "";
      const doneTag = isLargeOrder ? " ★" : "";
      masterLog(`${tag}${proxyTag}${srcTag}${selectTag} 选中矿工 ${pick.miner} (${model}, ${spendFlop} FLOP, ${maxTokens}t, ${turnCount}轮)，发起推理并结算...`, true);
      let api = null;
      try {
        const inferTimeoutMs = spendFlop >= 3.5 ? 900_000 : 720_000;
        let res;
        if (proxyState) {
          res = await runProxiedInferenceInChild(proxyState.proxyUrl, {
            mnemonic: w.mnemonic,
            miner: pick.miner,
            endpoint: pick.endpoint,
            model: pick.model || model,
            spendFlop,
            maxTokens,
            prompt,
            followUpPrompts,
            rpc: pick.rpc || "",
            via: pick.via || "force",
            ...(pick.indexerUrl ? { indexerUrl: pick.indexerUrl } : {}),
            ...(pick.maxDurationSeconds ? { maxDurationSeconds: pick.maxDurationSeconds } : {}),
          }, inferTimeoutMs);
        } else {
          const pf = await preflightMinerEndpoint(pick.endpoint, 4_000);
          if (!pf.ok) {
            throw new Error(`矿工预检未通过(${pf.reason || pf.status})，未上链免锁币`);
          }
          api = await connectInferRpc(pick.rpc, 25_000);
          res = await runDirectSession({
            api,
            signer: w.pair,
            miner: pick.miner,
            endpoint: pick.endpoint,
            model: pick.model || model,
            prompt,
            followUpPrompts,
            maxFlop: parseFlopToRaw(spendFlop),
            maxTokens,
            via: pick.via || "force",
            ...(pick.indexerUrl ? { indexerUrl: pick.indexerUrl } : {}),
            ...(pick.maxDurationSeconds ? { maxDurationSeconds: pick.maxDurationSeconds } : {}),
          });
        }
        recordMinerSuccess(pick.miner);
        recentInferOutcomes.push({ ts: Date.now(), isTimeout: false });
        masterLog(`${tag}${proxyTag}${srcTag}${doneTag} 推理结算成功! channelId=${res.channelId}`, true);
        await sleep(4_000);
        const finalInfo = await getOnChainFreeFlop(w.address);
        syncWalletMetrics(w, finalInfo, false);
        const nextRunAt = Date.now() + (24 * 3600 + 300) * 1000;
        w.status = "cooling";
        w.readyAt = nextRunAt;
        poolState[w.address] = {
          ...(poolState[w.address] || {}),
          nextRunAt,
          lastDoneAt: new Date().toISOString(),
          free: w.free,
          voucher: w.voucher,
        };
        savePoolState(poolState);
        masterLog(`${tag}${proxyTag}${doneTag} 完成! 余额: ${finalInfo.free} FLOP | Agent Voucher: ${finalInfo.vouchers}`, true);
        const isLargeSuccess = spendFlop >= 3.5;
        inferenceSuccessEvents.push({ ts: Date.now(), isLarge: isLargeSuccess });
        if (isLargeSuccess) {
          totalLargeSuccess++;
          sessionLargeSuccess++;
        } else {
          totalSmallSuccess++;
          sessionSmallSuccess++;
        }
        appendEventLog(
          INFERENCE_LOG_FILE,
          `[号#${w.idx}]${proxyTag || "[直连]"}${srcTag} 地址=${w.address} | 消耗=${spendFlop} FLOP | 矿工=${pick.miner} | channelId=${res.channelId} | 余额=${finalInfo.free} FLOP | Voucher=${finalInfo.vouchers}`
        );
        scheduleRender();
      } catch (err) {
        const errText = formatErr(err);
        if (/FEE_MULTIPLIER_EXCEEDED|exceeds ceiling|fee multiplier .* exceeds/i.test(errText)) {
          const nowTs = Date.now();
          highFeeCircuitUntil = Math.max(highFeeCircuitUntil, nowTs + 60_000);
          highFeePausedLogged = true;
          w.status = "funded";
          inferenceQueue.push({ walletIdx: w.idx, readyAt: nowTs + 60_000 });
          if (nowTs - lastHighFeeLogAt >= 30_000) {
            lastHighFeeLogAt = nowTs;
            masterLog(`${tag}${proxyTag}${srcTag}${tierTag} 命中链上费率上限(50x熔断，免拉黑矿工)，全局暂停推理 60s 等待回落: ${errText}`, true);
          }
          refreshNetworkGas().catch(() => {});
          return;
        }
        if (/矿工预检未通过/.test(errText)) {
          minerBusyUntil.set(pick.miner, Date.now() + 10 * 60 * 1000);
          w.status = "funded";
          inferenceQueue.push({ walletIdx: w.idx, readyAt: Date.now() + 3_000 });
          masterLog(`${tag}${proxyTag}${srcTag}${tierTag} ${errText}，矿工短封10m，3s后秒换矿工重试`, true);
          return;
        }
        if (/no live signed offer matches|durable direct sessions|offer open rejected before lock|channel did not appear on finalized chain|OfferNonceUsed|OfferExpired|OfferOpenFailed/i.test(errText)) {
          if (/FundsUnavailable|Inability to pay/i.test(errText)) {
            await sleep(5_000);
            const latest = await getOnChainFreeFlop(w.address).catch(() => null);
            if (latest) syncWalletMetrics(w, latest, true);
            if (latest && latest.free < MIN_INFER_FLOP) {
              const nextRunAt = Date.now() + (24 * 3600 + 300) * 1000;
              w.status = "cooling";
              w.readyAt = nextRunAt;
              poolState[w.address] = { ...(poolState[w.address] || {}), nextRunAt, free: w.free, voucher: w.voucher };
              savePoolState(poolState);
              masterLog(`${tag}${proxyTag}${srcTag}${tierTag} 余额不足手续费(${errText})，转入冷却`, true);
              return;
            }
            w.status = "funded";
            inferenceQueue.push({ walletIdx: w.idx, readyAt: Date.now() + 15_000 });
            masterLog(`${tag}${proxyTag}${srcTag}${tierTag} 余额/手续费不足(${errText})，15s后重派`, true);
            return;
          }
          minerBusyUntil.set(pick.miner, Date.now() + 90_000);
          w.status = "funded";
          inferenceQueue.push({ walletIdx: w.idx, readyAt: Date.now() + 5_000 });
          masterLog(`${tag}${proxyTag}${srcTag}${tierTag} 报价/参数未上链(${errText})，矿工避让90s，5s后换矿重派`, true);
          return;
        }
        if (/RPC连接超时|建连\/RPC超时|RPC节点确认块滞后|connectInferRpc|ECONNRESET|ETIMEDOUT|Abnormal Closure|disconnected from wss|1006::|WebSocket is not connected/i.test(errText)) {
          const backoffMs = 10_000 + Math.floor(Math.random() * 15_000);
          w.status = "funded";
          inferenceQueue.push({ walletIdx: w.idx, readyAt: Date.now() + backoffMs });
          masterLog(`${tag}${proxyTag}${srcTag}${tierTag} RPC连接异常(${errText})，退避 ${Math.round(backoffMs / 1000)}s 后重试`, true);
          return;
        }
        if (/aborted due to timeout|TimeoutError/i.test(errText)
          && !/→结算\d+s\]/.test(errText)
          && (/阶段:[^[\]]*?(?:启动|预检矿工|建连RPC|准备会话|开通道(?:\/推理)?)\d+s\]/.test(errText) || /→推理(?:[0-9]|[12][0-9])s\]/.test(errText) || !/\[阶段:/.test(errText))) {
          if (api) await api.disconnect().catch(() => {});
          if (/阶段:[^[\]]*?(?:启动|预检矿工|建连RPC|准备会话)\d+s\]/.test(errText)) {
            const backoffMs = 15_000 + Math.floor(Math.random() * 15_000);
            w.status = "funded";
            inferenceQueue.push({ walletIdx: w.idx, readyAt: Date.now() + backoffMs });
            masterLog(`${tag}${proxyTag}${srcTag}${tierTag} 准备/建连阶段请求超时中止(${errText})，免拉黑矿工，退避重试`, true);
            return;
          }
          await sleep(6_000);
          const checkAbort = await getOnChainFreeFlop(w.address).catch(() => null);
          if (checkAbort) syncWalletMetrics(w, checkAbort, true);
          if (checkAbort && (checkAbort.reserved >= 0.4 || (checkAbort.free > 0.001 && checkAbort.free < 0.4 && checkAbort.vouchers === 0))) {
            w.status = "channel_locked";
            w.readyAt = Date.now() + 12 * 60 * 1000;
            masterLog(`${tag}${proxyTag}${srcTag}${tierTag} 开通道阶段超时中止且已锁币(reserved=${checkAbort.reserved})，交由通道解救回收，免拉黑矿工`, true);
            return;
          }
          const backoffMs = 15_000 + Math.floor(Math.random() * 15_000);
          w.status = "funded";
          inferenceQueue.push({ walletIdx: w.idx, readyAt: Date.now() + backoffMs });
          masterLog(`${tag}${proxyTag}${srcTag}${tierTag} 开通道阶段超时中止且未锁币(${errText})，免拉黑矿工，退避重试`, true);
          return;
        }
        if (/offer open outcome unknown|open submission outcome unknown/i.test(errText)) {
          if (api) await api.disconnect().catch(() => {});
          await sleep(8_000);
          const checkOpen = await getOnChainFreeFlop(w.address).catch(() => null);
          if (checkOpen) {
            syncWalletMetrics(w, checkOpen, true);
            if (checkOpen.reserved < 0.4 && checkOpen.free >= Math.max(MIN_INFER_FLOP, status.free - 0.06)) {
              minerBusyUntil.set(pick.miner, Date.now() + 90_000);
              w.status = "funded";
              inferenceQueue.push({ walletIdx: w.idx, readyAt: Date.now() + 8_000 });
              masterLog(`${tag}${proxyTag}${srcTag}${tierTag} 开通道结果不明但复查未锁币(余额=${checkOpen.free})，免拉黑矿工，8s后换矿重派`, true);
              return;
            }
          }
        }
        recentInferOutcomes.push({ ts: Date.now(), isTimeout: /超时|timeout/i.test(errText) });
        if (/cooperative settlement outcome unknown/i.test(errText)) {
          if (api) await api.disconnect().catch(() => {});
          masterLog(`${tag}${proxyTag}${srcTag}${tierTag} 检测到 settlement outcome unknown，延迟 12s 自动复查链上状态...`, true);
          await sleep(12_000);
          const recheck = await getOnChainFreeFlop(w.address);
          syncWalletMetrics(w, recheck, false);
          if (recheck.reserved < 0.4 && (recheck.vouchers > status.vouchers || recheck.free < status.free - 0.3)) {
            recordMinerSuccess(pick.miner);
        recentInferOutcomes.push({ ts: Date.now(), isTimeout: false });
            const nextRunAt = Date.now() + (24 * 3600 + 300) * 1000;
            w.status = "cooling";
            w.readyAt = nextRunAt;
            poolState[w.address] = {
              ...(poolState[w.address] || {}),
              nextRunAt,
              lastDoneAt: new Date().toISOString(),
              free: w.free,
              voucher: w.voucher,
            };
            savePoolState(poolState);
            masterLog(`${tag}${proxyTag}${doneTag} 自动复查确认已结算完成! 余额: ${recheck.free} FLOP | Agent Voucher: ${recheck.vouchers}`, true);
            const isLargeSuccess = spendFlop >= 3.5;
            inferenceSuccessEvents.push({ ts: Date.now(), isLarge: isLargeSuccess });
            if (isLargeSuccess) {
              totalLargeSuccess++;
              sessionLargeSuccess++;
            } else {
              totalSmallSuccess++;
              sessionSmallSuccess++;
            }
            scheduleRender();
            return;
          }
        }
        if (/on-chain recovery failed/i.test(errText)) {
          const { coolMin } = recordMinerFailure(pick.miner, errText);
          inferenceFailEvents.push(Date.now());
          if (api) await api.disconnect().catch(() => {});
          await sleep(8_000);
          const recCheck = await getOnChainFreeFlop(w.address).catch(() => null);
          if (recCheck) syncWalletMetrics(w, recCheck, true);
          if (recCheck && (recCheck.reserved >= 0.4 || (recCheck.free > 0.001 && recCheck.free < 0.4 && recCheck.vouchers === 0))) {
            w.status = "channel_locked";
            w.readyAt = Date.now() + 12 * 60 * 1000;
            pendingDelayedRechecks.set(w.address, {
              walletIdx: w.idx,
              address: w.address,
              miner: pick.miner,
              spendFlop,
              prevVouchers: status.vouchers,
              prevFree: status.free,
              isLarge: spendFlop >= 3.5,
              checkAt: Date.now() + 6 * 60 * 1000,
              tag,
              proxyTag,
              doneTag,
            });
            masterLog(`${tag}${proxyTag}${srcTag}${tierTag} 遇到 on-chain recovery failed 且已锁币，矿工冷却${coolMin}m，转入6m延迟对账`, true);
          } else if (!recCheck || recCheck.free >= MIN_INFER_FLOP) {
            w.status = "funded";
            inferenceQueue.push({ walletIdx: w.idx, readyAt: Date.now() + 30_000 });
            masterLog(`${tag}${proxyTag}${srcTag}${tierTag} 遇到 on-chain recovery failed (未锁币)，矿工冷却${coolMin}m，30s后换矿重派`, true);
          } else {
            const nextRunAt = Date.now() + (24 * 3600 + 300) * 1000;
            w.status = "cooling";
            w.readyAt = nextRunAt;
            poolState[w.address] = { ...(poolState[w.address] || {}), nextRunAt, free: w.free, voucher: w.voucher };
            savePoolState(poolState);
          }
          return;
        }
        const { fails, coolMin, isCapacityConflict } = recordMinerFailure(pick.miner, errText);
        inferenceFailEvents.push(Date.now());
        const penaltyScore = getMinerPenaltyScore(pick.miner);
        if (isCapacityConflict) {
          masterLog(`${tag}${proxyTag}${srcTag}${tierTag} 矿工满载/竞态冲突(短封15m,不计熔断): ${errText}`, true);
        } else {
          masterLog(`${tag}${proxyTag}${srcTag}${tierTag} 推理失败(矿工累计失败${fails}次,拉黑${coolMin}m): ${errText}，复查余额...`, true);
          masterLog(`矿工拉黑/降权: ${pick.miner} | 累计失败${fails}次 · 拉黑${coolMin}m · 降权分${penaltyScore} (${tag}${proxyTag}${srcTag})`, true);
        }
        if (api) await api.disconnect().catch(() => {});
        await sleep(15_000);
        const latest = await getOnChainFreeFlop(w.address);
        syncWalletMetrics(w, latest, true);
        if (latest.free >= MIN_INFER_FLOP) {
          w.status = "funded";
          inferenceQueue.push({ walletIdx: w.idx, readyAt: Date.now() + 3 * 60 * 1000 });
        } else if (latest.reserved >= 0.4 || (latest.free > 0.001 && latest.free < 0.4 && latest.vouchers === 0)) {
          w.status = "channel_locked";
          w.readyAt = Date.now() + 12 * 60 * 1000;
          if (/cooperative settlement outcome unknown|结算\(onVerified后\)超时|代理推理总超时|offer open outcome unknown|open submission outcome unknown/i.test(errText)) {
            pendingDelayedRechecks.set(w.address, {
              walletIdx: w.idx,
              address: w.address,
              miner: pick.miner,
              spendFlop,
              prevVouchers: status.vouchers,
              prevFree: status.free,
              isLarge: spendFlop >= 3.5,
              checkAt: Date.now() + 6 * 60 * 1000,
              tag,
              proxyTag,
              doneTag,
            });
          }
        } else {
          const nextRunAt = Date.now() + (24 * 3600 + 300) * 1000;
          w.status = "cooling";
          w.readyAt = nextRunAt;
          poolState[w.address] = { ...(poolState[w.address] || {}), nextRunAt, free: w.free, voucher: w.voucher };
          savePoolState(poolState);
        }
      } finally {
        if (api) await api.disconnect().catch(() => {});
      }
    } catch (e) {
      const msg = String(e?.message || e);
      const backoffMs = /RPC|超时|timeout/i.test(msg) ? (10_000 + Math.floor(Math.random() * 15_000)) : 120_000;
      w.status = "funded";
      inferenceQueue.push({ walletIdx: w.idx, readyAt: Date.now() + backoffMs });
      masterLog(`${tag}${proxyTag} 推理调度异常: ${msg} (${Math.round(backoffMs / 1000)}s后重试)`);
    } finally {
      w.inferIsLarge = false;
      if (acquiredLargeSlot) activeLargeInferCount = Math.max(0, activeLargeInferCount - 1);
      if (acquiredMiner) minerLocks.get(acquiredMiner)?.delete(w.idx);
      if (acquiredProxyWid) busyInferIps.delete(acquiredProxyWid);
      activeInferCount--;
      scheduleRender();
      scheduleDispatchWithJitter();
    }
  }

  async function backgroundSyncAllVouchers() {
    if (voucherSyncRunning) return;
    voucherSyncRunning = true;
    const wallets = Array.from(walletMap.values());
    try {
      // 第一步：直接从链上 RPC 分批(每200个)拉取全部钱包实时可用余额、锁定余额与 Agent Voucher（零限流）
      let api = null;
      let rpcVoucherSynced = false;
      try {
        api = await connectRpcWithTimeout(45_000);
        const canBatchVoucher = Boolean(api.query.assets?.account?.multi);
        let allVoucherChunksOk = canBatchVoucher;
        for (let offset = 0; offset < wallets.length; offset += 200) {
          const chunk = wallets.slice(offset, offset + 200);
          const [accts, voucherOpts] = await Promise.all([
            api.query.system.account.multi(chunk.map((w) => w.address)),
            canBatchVoucher
              ? api.query.assets.account.multi(chunk.map((w) => [AGENT_VOUCHER_ASSET_ID, w.address])).catch(() => {
                  allVoucherChunksOk = false;
                  return null;
                })
              : null,
          ]);
          for (let i = 0; i < chunk.length; i++) {
            const w = chunk[i];
            const acct = accts[i];
            if (!acct?.data) continue;
            const free = Number(formatRawFlop(BigInt(acct.data.free.toString())));
            const reserved = Number(formatRawFlop(BigInt(acct.data.reserved.toString())));
            const vouchers = voucherOpts ? parseVoucherOption(voucherOpts[i]) : null;
            syncWalletMetrics(w, { free, reserved, ...(vouchers !== null ? { vouchers } : {}) }, false);
            if (w.free >= MIN_INFER_FLOP && w.status !== "inferring" && w.status !== "funded" && w.status !== "claiming") {
              const pIdx = walletPool.indexOf(w.idx);
              if (pIdx !== -1) walletPool.splice(pIdx, 1);
              w.status = "funded";
              w.readyAt = 0;
              if (!inferenceQueue.some((x) => x.walletIdx === w.idx)) {
                inferenceQueue.push({ walletIdx: w.idx, readyAt: Date.now() + 5_000 });
              }
            }
          }
          chainScanProgress = Math.min(wallets.length, offset + chunk.length);
          scheduleRender();
          if (offset + 200 < wallets.length) await sleep(100);
        }
        rpcVoucherSynced = allVoucherChunksOk;
        chainScanDone = true;
        savePoolState(poolState);
        scheduleRender();
      } catch {} finally {
        if (api) await api.disconnect().catch(() => {});
      }

      if (rpcVoucherSynced) return;

      // 第二步（仅在链上批量查 Voucher 失败时兜底）：低频串行核对非零钱包的 Agent Voucher，遇 429 自动退避重试
      let updated = 0;
      for (const w of wallets) {
        const shouldCheckVoucher =
          w.free > 0.0001 ||
          w.reserved > 0 ||
          w.voucher > 0 ||
          w.status === "cooling" ||
          Boolean(poolState[w.address]?.lastDoneAt);
        if (!shouldCheckVoucher) continue;

        for (let attempt = 0; attempt < 3; attempt++) {
          const { status, data } = await lookupAccountWithStatus(w.address);
          if (status === 429) {
            await sleep(15_000);
            continue;
          }
          if (data?.vouchers?.agent !== undefined) {
            syncWalletMetrics(
              w,
              {
                free: data.flop?.free,
                reserved: data.flop?.reserved,
                vouchers: Number(data.vouchers.agent ?? 0),
              },
              false
            );
            updated++;
            if (updated % 10 === 0) {
              savePoolState(poolState);
              scheduleRender();
            }
          }
          break;
        }
        await sleep(1_200);
      }
      chainScanDone = true;
      savePoolState(poolState);
      scheduleRender();
    } finally {
      voucherSyncRunning = false;
    }
  }

  function signAndSendExtrinsic(api, tx, pair, timeoutMs = 45_000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let unsub = null;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (unsub) try { unsub(); } catch {}
        reject(new Error("tx timeout"));
      }, timeoutMs);

      tx.signAndSend(pair, ({ status, txHash, dispatchError }) => {
        if (settled) return;
        if (dispatchError) {
          settled = true;
          clearTimeout(timer);
          if (unsub) try { unsub(); } catch {}
          let errMsg = dispatchError.toString();
          if (dispatchError.isModule) {
            try {
              const decoded = api.registry.findMetaError(dispatchError.asModule);
              errMsg = `${decoded.section}.${decoded.name}`;
            } catch {}
          }
          reject(new Error(errMsg));
          return;
        }
        if (status.isInBlock || status.isFinalized) {
          settled = true;
          clearTimeout(timer);
          if (unsub) try { unsub(); } catch {}
          resolve(txHash.toHex());
        }
      })
        .then((u) => {
          unsub = u;
          if (settled && unsub) try { unsub(); } catch {}
        })
        .catch((e) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(e);
        });
    });
  }

  let rescueRunning = false;
  const rescueChannelCooldownUntil = new Map();
  async function rescueLockedChannels() {
    if (rescueRunning) return;
    rescueRunning = true;
    const addressToWallet = new Map();
    for (const w of walletMap.values()) addressToWallet.set(w.address, w);

    let api = null;
    try {
      api = await connectRpcWithTimeout(30_000);
      const currentBlock = (await api.rpc.chain.getHeader()).number.toNumber();
      let startKey;
      const maxPages = 500;
      let refundedCount = 0;

      for (let page = 0; page < maxPages; page++) {
        const keys = await api.query.computeChannel.channels.keysPaged({
          args: [],
          pageSize: 500,
          startKey,
        });
        if (!keys || keys.length === 0) break;

        const ids = keys.map((k) => k.args[0].toHex());
        const vals = await api.query.computeChannel.channels.multi(ids);

        for (let idx = 0; idx < ids.length; idx++) {
          const channelIdHex = ids[idx];
          const val = vals[idx];
          if (!val || val.isNone || val.isEmpty) continue;
          const ch = val.unwrap ? val.unwrap().toJSON() : val.toJSON();
          const w = addressToWallet.get(ch?.agent);
          if (!w) continue;

          const stLower = (typeof ch.state === "string" ? ch.state : Object.keys(ch.state || {})[0] || "").toLowerCase();
          if (/^(closed|settled|refunded|timedout)$/.test(stLower)) continue;

          if ((rescueChannelCooldownUntil.get(channelIdHex) || 0) > Date.now()) continue;
          let method = null;
          if (/force|pending/.test(stLower)) {
            method = "expireForceOpen";
          } else if (stLower === "open") {
            const openedAt = Number(ch.openedAt || 0);
            const maxDuration = Number(ch.sla?.maxDuration ?? ch.sla?.max_duration ?? 1200);
            const processedTurns = Number(ch.turns ?? ch.turnCount ?? ch.processedTurns ?? 0);
            if (processedTurns === 0 && currentBlock > openedAt + maxDuration + 10) {
              method = "timeout";
            }
          }
          if (!method || !api.tx.computeChannel?.[method]) continue;

          try {
            rescueChannelCooldownUntil.set(channelIdHex, Date.now() + 60_000);
            await signAndSendExtrinsic(api, api.tx.computeChannel[method](channelIdHex), w.pair);
            refundedCount++;
            await sleep(3_000);
            const after = await getOnChainFreeFlop(w.address);
            syncWalletMetrics(w, after, true);
            const okMsg = `[${now()}] [号#${w.idx}] 超时退款成功! (${method}, 余额=${after.free} FLOP)，已送入推理池`;
            pushLog(colorizeLine("[通道解救]", okMsg), okMsg);
            appendEventLog(
              REFUND_LOG_FILE,
              `[号#${w.idx}] 地址=${w.address} | 方式=${method} | channelId=${channelIdHex} | 退回后余额=${after.free} FLOP`
            );
            if (after.free >= MIN_INFER_FLOP && w.status !== "inferring" && w.status !== "funded") {
              const poolIdx = walletPool.indexOf(w.idx);
              if (poolIdx !== -1) walletPool.splice(poolIdx, 1);
              w.status = "funded";
              w.readyAt = 0;
              if (!inferenceQueue.some((x) => x.walletIdx === w.idx)) {
                inferenceQueue.push({ walletIdx: w.idx, readyAt: Date.now() + 5_000 });
              }
            }
            scheduleRender();
          } catch (err) {
            const errLine = `[号#${w.idx}] ${method} 暂未退回(已冷却60s待核验): ${err?.message || err}`;
            pushLog(colorizeLine("[通道解救]", errLine));
          }
        }

        if (keys.length < 500) break;
        startKey = keys[keys.length - 1].toHex();
        await sleep(50);
      }

      if (refundedCount > 0) {
        const sumMsg = `[${now()}] 扫描完成: 本轮共退回 ${refundedCount} 个超时通道`;
        pushLog(colorizeLine("[通道解救]", sumMsg), sumMsg);
        scheduleRender();
      }
    } catch (e) {
      pushLog(colorizeLine("[通道解救]", `[${now()}] 扫描通道异常: ${e?.message || e}`));
    } finally {
      if (api) await api.disconnect().catch(() => {});
      rescueRunning = false;
    }
  }

  refreshAvailableMemory();
  setInterval(refreshAvailableMemory, 10_000);

  let dispatchTimer = null;
  let nextDispatchAllowedAt = 0;

  function scheduleDispatchWithJitter() {
    if (dispatchTimer) return;
    const delay = 500 + Math.floor(Math.random() * 1500);
    dispatchTimer = setTimeout(() => {
      dispatchTimer = null;
      dispatchInferenceSlots();
    }, delay);
  }

  const pendingDelayedRechecks = new Map();
  let delayedRecheckRunning = false;
  async function processDelayedSettlementRechecks() {
    if (delayedRecheckRunning || pendingDelayedRechecks.size === 0) return;
    delayedRecheckRunning = true;
    try {
      const nowTs = Date.now();
      for (const [addr, item] of Array.from(pendingDelayedRechecks.entries())) {
        if (nowTs < item.checkAt) continue;
        pendingDelayedRechecks.delete(addr);
        try {
          const recheck = await getOnChainFreeFlop(addr);
          const w = walletMap.get(item.walletIdx);
          if (!w) continue;
          syncWalletMetrics(w, recheck, false);
          if (recheck.reserved < 0.4 && (recheck.vouchers > item.prevVouchers || recheck.free < item.prevFree - 0.3)) {
            const nextRunAt = Date.now() + (24 * 3600 + 300) * 1000;
            w.status = "cooling";
            w.readyAt = nextRunAt;
            poolState[w.address] = {
              ...(poolState[w.address] || {}),
              nextRunAt,
              lastDoneAt: new Date().toISOString(),
              free: w.free,
              voucher: w.voucher,
            };
            savePoolState(poolState);
            inferenceSuccessEvents.push({ ts: Date.now(), isLarge: item.isLarge });
            if (item.isLarge) {
              totalLargeSuccess++;
              sessionLargeSuccess++;
            } else {
              totalSmallSuccess++;
              sessionSmallSuccess++;
            }
            appendEventLog(
              INFERENCE_LOG_FILE,
              `[号#${w.idx}]${item.proxyTag || "[直连]"}[延迟对账] 地址=${w.address} | 消耗=${item.spendFlop} FLOP | 矿工=${item.miner} | 余额=${recheck.free} FLOP | Voucher=${recheck.vouchers}`
            );
            masterLog(`${item.tag}${item.proxyTag}${item.doneTag} 延迟对账确认已结算完成! 余额: ${recheck.free} FLOP | Agent Voucher: ${recheck.vouchers}`, true);
            scheduleRender();
          }
        } catch {}
      }
    } finally {
      delayedRecheckRunning = false;
    }
  }

  function dispatchInferenceSlots() {
    const nowTs = Date.now();
    if (isHighFeePaused(nowTs)) return;
    if (nowTs < nextDispatchAllowedAt) return;
    const { effectiveCap } = getInferConcurrencyState();
    if (activeInferCount >= effectiveCap || inferenceQueue.length === 0) return;
    let launched = 0;
    while (activeInferCount < effectiveCap && launched < 3 && inferenceQueue.length > 0) {
      let pickIdx = -1;
      const largeSlotsFull = activeLargeInferCount >= getEffectiveLargeCap();
      const lowGasShareQuota = (networkGasMultiplier === null || networkGasMultiplier < 10)
        && activeLargeInferCount >= Math.max(4, Math.floor(effectiveCap * 0.6));
      let hasReadySmall = false;
      if (lowGasShareQuota) {
        hasReadySmall = inferenceQueue.some((it) => it.readyAt <= nowTs && Number(walletMap.get(it.walletIdx)?.free || 0) < 3.6);
      }
      for (let i = 0; i < inferenceQueue.length; i++) {
        if (inferenceQueue[i].readyAt > nowTs) continue;
        const w = walletMap.get(inferenceQueue[i].walletIdx);
        const isLargeCandidate = Number(w?.free || 0) >= 3.6;
        if (isLargeCandidate) {
          if (largeSlotsFull || hasReadySmall) continue;
          pickIdx = i;
          break;
        }
        if (pickIdx === -1) {
          pickIdx = i;
          if (hasReadySmall) break;
        }
      }
      if (pickIdx === -1) break;
      const item = inferenceQueue.splice(pickIdx, 1)[0];
      const pickedW = walletMap.get(item.walletIdx);
      const isLargeDispatch = Number(pickedW?.free || 0) >= 3.6;
      if (isLargeDispatch) activeLargeInferCount++;
      launched++;
      runInferenceTask(item.walletIdx, isLargeDispatch);
    }
    if (launched > 0) {
      nextDispatchAllowedAt = Date.now() + 500 + Math.floor(Math.random() * 1500);
    }
  }

  setInterval(dispatchInferenceSlots, 1_500);

  setInterval(recycleCoolingWallets, 60_000);
  setInterval(renderScreen, 1_000);
  backgroundSyncAllVouchers().catch(() => {});
  setInterval(() => backgroundSyncAllVouchers().catch(() => {}), 30 * 60 * 1000);
  refreshRemoteCustomMiners().catch(() => {});
  setInterval(() => refreshRemoteCustomMiners().catch(() => {}), 5 * 60 * 1000);
  refreshNetworkGas().catch(() => {});
  setInterval(() => refreshNetworkGas().catch(() => {}), 30_000);
  setInterval(() => processDelayedSettlementRechecks().catch(() => {}), 60_000);
  setTimeout(() => checkRemoteNewVersion().catch(() => {}), 15_000);
  setInterval(() => checkRemoteNewVersion().catch(() => {}), 15 * 60 * 1000);
  Promise.allSettled([fetchOfficialMinersList(), fetchFlopMeshMiners()]).then(() => scheduleRender());
  setTimeout(() => rescueLockedChannels().catch(() => {}), 10_000);
  setInterval(() => rescueLockedChannels().catch(() => {}), 3 * 60 * 1000);

  const initConc = getInferConcurrencyState();
  pushLog(`${C.cyan}[${now()}] 启动方案B · 动态钱包池 ${SCRIPT_VERSION} | IP数: ${totalIps} | 钱包池: ${walletPool.length} (总${totalWallets}) | 推理并发: ${initConc.effectiveCap} (智能适配 ${Math.round(sysTotalMemGB)}G/${sysCpuThreads}核)${C.reset}`, "启动方案B");
  pushLog(`${C.cyan}[${now()}] [${SCRIPT_VERSION}更新] ${SCRIPT_CHANGELOG}${C.reset}`, "启动方案B");
  renderScreen();

  const workerLog = (prefix, rawMsg, good = false) => {
    const routine = isRoutineLine(rawMsg);
    pushLog(colorizeLine(prefix, rawMsg), good ? rawMsg : rawMsg);
    if (logMode === 0 || (logMode === 1 && isGoodNewsLine(rawMsg)) || !routine) {
      scheduleRender();
    }
  };

  async function runVirtualIpWorker(wid) {
    const wState = workerStates.get(wid);
    if (!wState) return;
    const prefix = `[IP${String(wid).padStart(2, "0")}]`;

    const getAgent = () => {
      if (!wState.agent) {
        wState.agent = new ProxyAgent({
          uri: wState.proxyUrl,
          connections: 2,
          keepAliveTimeout: 10_000,
          keepAliveMaxTimeout: 15_000,
        });
      }
      return wState.agent;
    };

    const releaseAgent = () => {
      if (!wState.agent) return;
      const a = wState.agent;
      wState.agent = null;
      a.close().catch(() => {});
    };

    const runWithProxy = (fn) =>
      proxyContext.run({ wid, proxyUrl: wState.proxyUrl, agent: getAgent() }, fn);

    if (totalIps <= 240) {
      try {
        const ipInfo = await claimGate(() =>
          runWithProxy(async () => {
            const r = await fetch("https://api.ipify.org?format=json", { signal: AbortSignal.timeout(15_000) });
            return await r.json();
          })
        );
        if (ipInfo?.ip) wState.exitIp = ipInfo.ip;
        wState.ipStatus = "就绪";
      } catch (e) {
        wState.ipStatus = "测速超时";
        workerLog(prefix, `[${now()}] 代理检测超时 (${formatErr(e)})，将直接尝试领水验证...`);
      }
    } else {
      wState.ipStatus = "就绪";
    }
    scheduleRender();

    async function claimOnceForWallet(w, initNonce) {
      const maxPending = 320;
      let consecutiveErrors = 0;
      let nonceRetries = 0;
      let nonce = initNonce;
      const tag = `[号#${w.idx}]`;
      const persistNonce = (nextNonce) => {
        nonce = String(nextNonce);
        poolState[w.address] = { ...(poolState[w.address] || {}), nonce };
        savePoolState(poolState);
      };
      const bumpNonce = () => {
        const cur = BigInt(/^\d+$/.test(String(nonce || "")) ? nonce : Date.now());
        persistNonce(cur + 1n);
      };
      const freshNonce = () => {
        const cur = BigInt(/^\d+$/.test(String(nonce || "")) ? nonce : 0);
        const nowBi = BigInt(Date.now());
        persistNonce(nowBi > cur ? nowBi : cur + 1n);
      };

      while (true) {
        let step;
        try {
          step = await claimGate(() =>
            runWithProxy(async () => {
              const r = await fetch(`${TESTNET.faucet}/limits`, { signal: AbortSignal.timeout(15_000) });
              if (r.status === 429) {
                const waitSec = Math.max(180, Number(r.headers.get("retry-after") || 3600) + 30);
                return { type: "done", res: { outcome: "ip_error", reason: "429限流", restMs: waitSec * 1000 } };
              }
              if (!r.ok) {
                return { type: "http_err", status: r.status };
              }
              const d = await r.json();
              const pending = Number(d?.faucet?.pendingGrants ?? 999);
              const remaining = BigInt(d?.faucet?.dailyCap?.remainingFlop ?? "0");
              if (d?.faucet?.status !== "open" || d?.signingHeld || remaining <= 0n || pending > maxPending) {
                return { type: "busy", pending };
              }
              if (!nonce) {
                nonce = String(Date.now());
                poolState[w.address] = { ...(poolState[w.address] || {}), nonce };
                savePoolState(poolState);
              }
              wState.ipStatus = "发起领水中";
              workerLog(prefix, `[${now()}] ${tag} 队列允许 (pending=${pending})，发起签名领水...`);
              const res = await claimTestnetAgentFunds(w.address, { nonce, asyncClaims: true, sign: (m) => u8aToHex(w.pair.sign(m)) });
              return { type: "claim_res", res };
            })
          );
        } catch (e) {
          releaseAgent();
          consecutiveErrors++;
          wState.ipStatus = `异常(${consecutiveErrors}/3)`;
          workerLog(prefix, `[${now()}] ${tag} 领水异常 (${consecutiveErrors}/3): ${formatErr(e)}`);
          if (consecutiveErrors >= 3) {
            return { outcome: "ip_error", reason: "连续异常3次", restMs: 30 * 60 * 1000 };
          }
          await sleep(30_000);
          continue;
        }

        if (step.type === "done") return step.res;
        if (step.type === "http_err") {
          consecutiveErrors++;
          if (consecutiveErrors >= 3) {
            return { outcome: "ip_error", reason: `连续HTTP ${step.status}`, restMs: 30 * 60 * 1000 };
          }
          await sleep(30_000);
          continue;
        }
        if (step.type === "busy") {
          wState.ipStatus = `拥堵(p=${step.pending})`;
          workerLog(prefix, `[${now()}] ${tag} 暂不出手 (pending=${step.pending})，等 30s...`);
          await sleep(30_000);
          continue;
        }

        const res = step.res;
        consecutiveErrors = 0;
        if (res.outcome === "accepted") {
          return { outcome: "accepted", amount: res.amount, txHash: res.txHash };
        }
        if (res.status === 429) {
          const waitSec = Math.max(180, Number(res.retryAfterSeconds || 3600) + 30);
          const reasonStr = String(res.reason || "").toLowerCase();
          if (reasonStr.includes("agent") || reasonStr.includes("address") || (waitSec > 7200 && !reasonStr.includes("ip"))) {
            return { outcome: "wallet_cooldown", nextRunAt: Date.now() + waitSec * 1000, reason: res.reason || "429" };
          }
          return {
            outcome: "ip_error",
            reason: reasonStr.includes("ip") ? "IP24h上限" : "429限流",
            restMs: waitSec * 1000,
          };
        }
        if (res.outcome === "unknown" || res.status === 503) {
          wState.ipStatus = "排队重试中";
          workerLog(prefix, `[${now()}] ${tag} 水龙头繁忙，保留 nonce，30s 后重试...`);
          await sleep(30_000);
          continue;
        }
        if (res.outcome === "refused") {
          const reasonStr = String(res.reason || res.error || "").toLowerCase();
          if (reasonStr.includes("agent_spend_missing")) {
            return { outcome: "wallet_cooldown", nextRunAt: Date.now() + 25 * 60 * 1000, reason: res.reason };
          }
          if (reasonStr.includes("signing_held") || reasonStr.includes("indexer_unavailable")) {
            wState.ipStatus = "水龙头暂停/同步";
            workerLog(prefix, `[${now()}] ${tag} 水龙头状态 ${res.reason}，保留 nonce，30s 后重试...`);
            await sleep(30_000);
            continue;
          }
          if (reasonStr.includes("faucet_busy") && nonceRetries < 3) {
            nonceRetries++;
            bumpNonce();
            wState.ipStatus = "Nonce+1重试";
            workerLog(prefix, `[${now()}] ${tag} faucet_busy，nonce+1 (${nonceRetries}/3)，20s 后重试...`);
            await sleep(20_000);
            continue;
          }
          if (
            (reasonStr.includes("nonce_reused") ||
              reasonStr.includes("transfer_failed") ||
              reasonStr.includes("transfer_preparation_failed")) &&
            nonceRetries < 3
          ) {
            nonceRetries++;
            freshNonce();
            wState.ipStatus = "换新Nonce重试";
            workerLog(prefix, `[${now()}] ${tag} ${res.reason}，更换新 nonce (${nonceRetries}/3)，15s 后重试...`);
            await sleep(15_000);
            continue;
          }
          if (res.nextEligibleAt) {
            const nextTs = Date.parse(res.nextEligibleAt) + 60_000;
            if (reasonStr.includes("ip")) {
              return { outcome: "ip_error", reason: "IP24h上限", restMs: Math.max(300_000, nextTs - Date.now()) };
            }
            return { outcome: "wallet_cooldown", nextRunAt: nextTs, reason: res.reason || "冷却中" };
          }
          return { outcome: "ip_error", reason: res.reason || res.error || "被拒", restMs: 5 * 60 * 1000 };
        }
        await sleep(60_000);
      }
    }

    async function handleIpError(w, reason, restMs) {
      w.status = "queued";
      w.assignedWid = null;
      walletPool.push(w.idx);
      wState.currentWalletLabel = "-";
      wState.consecutiveIpFails++;

      if (walletPool.length > totalIps && wState.consecutiveIpFails === 1) {
        workerLog(prefix, `号#${w.idx}已回池，池内号多(${walletPool.length}>${totalIps})，换下一个号试探一次 (${reason})...`);
        scheduleRender();
        return;
      }

      const finalRestMs = Math.max(60_000, Number(restMs) || 30 * 60 * 1000);
      wState.consecutiveIpFails = 0;
      wState.restingUntil = Date.now() + finalRestMs;
      wState.restReason = reason || "";
      wState.ipStatus = `休息中(${Math.ceil(finalRestMs / 60_000)}m)`;
      const reasonHint = walletPool.length <= totalIps ? "池内号<=IP数" : "连续2个号失败";
      workerLog(prefix, `${reason} (${reasonHint})，号#${w.idx}已回池，本IP休息 ${Math.ceil(finalRestMs / 60_000)}m`);
      if (finalRestMs >= 5 * 60 * 1000) releaseAgent();
      scheduleRender();
      await sleep(finalRestMs);
      wState.restingUntil = 0;
      wState.ipStatus = "休眠醒来";
      scheduleRender();
    }

    while (true) {
      let currentWallet = null;
      try {
        recycleCoolingWallets();
        if (walletPool.length === 0) {
          wState.currentWalletLabel = "-";
          wState.ipStatus = "池空待命";
          releaseAgent();
          scheduleRender();
          await sleep(30_000);
          continue;
        }

        const wIdx = popNextWalletFromPool();
        const w = walletMap.get(wIdx);
        if (!w) {
          await sleep(5_000);
          continue;
        }
        currentWallet = w;
        w.status = "claiming";
        w.assignedWid = wid;
        wState.currentWalletLabel = `#${wIdx}`;
        wState.ipStatus = "查余额中";
        wState.restingUntil = 0;
        wState.restReason = "";
        scheduleRender();

        const savedMeta = poolState[w.address] || {};
        const isBrandNewWallet =
          !savedMeta.lastClaimAt &&
          !savedMeta.lastDoneAt &&
          Number(w.free || 0) === 0 &&
          Number(w.reserved || 0) === 0 &&
          Number(w.voucher || 0) === 0;

        const tag = `[号#${wIdx}]`;
        if (!isBrandNewWallet) {
          let status;
          try {
            status = await claimGate(() => runWithProxy(() => getOnChainFreeFlop(w.address)));
          } catch (e) {
            const errText = formatErr(e);
            workerLog(prefix, `[${now()}] ${tag} 查余额异常: ${errText}`);
            if (/RPC连接超时|RPC查余额超时/i.test(errText)) {
              w.status = "queued";
              w.assignedWid = null;
              walletPool.push(w.idx);
              wState.currentWalletLabel = "-";
              wState.ipStatus = "RPC拥堵稍候";
              scheduleRender();
              await sleep(20_000);
              continue;
            }
            await handleIpError(w, "查余额超时", 10 * 60 * 1000);
            continue;
          }

          syncWalletMetrics(w, status, true);
          scheduleRender();

          if (status.free >= MIN_INFER_FLOP) {
            workerLog(prefix, `[${now()}] ${tag} 已有余额 ${status.free} FLOP，送去推理池，切下一个号`);
            w.status = "funded";
            w.assignedWid = null;
            inferenceQueue.push({ walletIdx: w.idx, readyAt: Date.now() });
            wState.consecutiveIpFails = 0;
            wState.currentWalletLabel = "-";
            scheduleRender();
            continue;
          }

          if (status.reserved >= 0.4 || (status.free > 0.001 && status.free < 0.4 && status.vouchers === 0)) {
            workerLog(prefix, `[${now()}] ${tag} 通道锁定/未结算 (free=${status.free}, reserved=${status.reserved})，切下一个号`);
            w.status = "channel_locked";
            w.readyAt = Date.now() + 25 * 60 * 1000;
            w.assignedWid = null;
            wState.consecutiveIpFails = 0;
            wState.currentWalletLabel = "-";
            scheduleRender();
            continue;
          }
        }

        const claimRes = await claimOnceForWallet(w, poolState[w.address]?.nonce || null);
        if (claimRes.outcome === "accepted") {
          delete poolState[w.address]?.nonce;
          const claimedAmt = Number(claimRes.amount || 0);
          if (claimedAmt > 0) {
            w.free = Number((Number(w.free || 0) + claimedAmt).toFixed(6));
          }
          poolState[w.address] = { ...(poolState[w.address] || {}), lastClaimAt: Date.now(), free: w.free };
          savePoolState(poolState);
          w.status = "funded";
          w.assignedWid = null;
          inferenceQueue.push({ walletIdx: w.idx, readyAt: Date.now() + 20_000 });
          wState.claimedToday++;
          faucetSuccessEvents.push(Date.now());
          wState.consecutiveIpFails = 0;
          wState.currentWalletLabel = "-";
          wState.ipStatus = `刚领#${w.idx}`;
          const line = `[${now()}] [号#${w.idx}] 领水成功! 到账 ${claimRes.amount} FLOP, txHash=${claimRes.txHash}`;
          pushLog(colorizeLine(prefix, line), line);
          appendEventLog(
            FAUCET_LOG_FILE,
            `${prefix} [号#${w.idx}] 地址=${w.address} | 到账 ${claimRes.amount} FLOP | txHash=${claimRes.txHash}`
          );
          scheduleRender();
          await sleep(15_000);
        } else if (claimRes.outcome === "wallet_cooldown") {
          workerLog(prefix, `[${now()}] ${tag} 钱包冷却中 (${claimRes.reason})，放回冷却等待并切下一个号`);
          delete poolState[w.address]?.nonce;
          poolState[w.address] = { ...(poolState[w.address] || {}), nextRunAt: claimRes.nextRunAt };
          savePoolState(poolState);
          w.status = "cooling";
          w.readyAt = claimRes.nextRunAt;
          w.assignedWid = null;
          wState.consecutiveIpFails = 0;
          wState.currentWalletLabel = "-";
          scheduleRender();
        } else if (claimRes.outcome === "ip_error") {
          await handleIpError(w, claimRes.reason, claimRes.restMs);
        }
      } catch (err) {
        if (currentWallet && currentWallet.status === "claiming" && currentWallet.assignedWid === wid) {
          currentWallet.status = "queued";
          currentWallet.assignedWid = null;
          walletPool.push(currentWallet.idx);
        }
        wState.currentWalletLabel = "-";
        wState.ipStatus = "协程异常";
        workerLog(prefix, `[${now()}] 协程异常已恢复: ${err?.message || err}`);
        releaseAgent();
        await sleep(15_000);
      }
    }
  }

  for (let wid = 1; wid <= totalIps; wid++) {
    runVirtualIpWorker(wid);
    if (wid % 50 === 0) await sleep(50);
  }
}

// ==================== 短生命子进程：走指定代理完成单次防女巫推理 ====================
async function runInferWorker() {
  const directDispatcher = getGlobalDispatcher();
  const proxyAgent = new ProxyAgent(process.env.PROXY_URL);
  class InferRoutingDispatcher extends Dispatcher {
    dispatch(options, handler) {
      let host = "";
      try { host = new URL(String(options.origin || "")).hostname.toLowerCase(); } catch {}
      if (host === "mailbox.testnet.flop.network" || host === "flopmesh.com") {
        return directDispatcher.dispatch(options, handler);
      }
      return proxyAgent.dispatch(options, handler);
    }
    close() { return Promise.allSettled([proxyAgent.close(), directDispatcher.close()]); }
    destroy(err) { return Promise.allSettled([proxyAgent.destroy(err), directDispatcher.destroy(err)]); }
  }
  setGlobalDispatcher(new InferRoutingDispatcher());
  const payload = JSON.parse(process.env.INFER_PAYLOAD || "{}");
  await cryptoWaitReady();
  const keyring = new Keyring({ type: "sr25519", ss58Format: FLOP_SS58_FORMAT });
  const pair = keyring.addFromUri(payload.mnemonic);
  let api = null;
  try {
    if (process.send) process.send({ type: "stage", stage: "预检矿工" });
    const pf = await preflightMinerEndpoint(payload.endpoint, 4_500);
    if (!pf.ok) {
      throw new Error(`矿工预检未通过(${pf.reason || pf.status})，未上链免锁币`);
    }
    if (process.send) process.send({ type: "stage", stage: "建连RPC" });
    api = await connectInferRpc(payload.rpc, 25_000);
    const viaMode = payload.via || "force";
    if (process.send) process.send({ type: "stage", stage: "准备会话" });
    const res = await runDirectSession({
      api,
      signer: pair,
      miner: payload.miner,
      endpoint: payload.endpoint,
      model: payload.model,
      prompt: payload.prompt || pickRandomPrompt(Number(payload.spendFlop) >= 3.5),
      ...(Array.isArray(payload.followUpPrompts) && payload.followUpPrompts.length > 0 ? { followUpPrompts: payload.followUpPrompts } : {}),
      maxFlop: parseFlopToRaw(payload.spendFlop),
      maxTokens: Number(payload.maxTokens) || (Number(payload.spendFlop) >= 3.5 ? LARGE_MAX_TOKENS : 128),
      via: viaMode,
      beforeOpen: async () => { if (process.send) process.send({ type: "stage", stage: viaMode === "force" ? "开通道" : "开通道/推理" }); },
      ...(viaMode === "force" ? { onPrepared: async () => { if (process.send) process.send({ type: "stage", stage: "推理" }); } } : {}),
      onVerified: async () => { if (process.send) process.send({ type: "stage", stage: "结算", verified: true }); },
      ...(payload.indexerUrl ? { indexerUrl: payload.indexerUrl } : {}),
      ...(payload.maxDurationSeconds ? { maxDurationSeconds: Number(payload.maxDurationSeconds) } : {}),
    });
    if (process.send) process.send({ type: "stage", stage: "结算完成" });
    if (process.send) process.send({ type: "infer_ok", channelId: String(res.channelId) });
    await sleep(200);
  } catch (e) {
    if (process.send) process.send({ type: "infer_err", message: formatErr(e) });
    await sleep(200);
    process.exitCode = 1;
  } finally {
    if (api) await api.disconnect().catch(() => {});
  }
}

if (process.env.FLOP_POOL_INFER === "1") {
  runInferWorker().catch((e) => { console.error("InferWorker Fatal:", e?.message || e); process.exit(1); });
} else {
  runMaster().catch((e) => { console.error("Master Fatal:", e?.message || e); process.exit(1); });
}
