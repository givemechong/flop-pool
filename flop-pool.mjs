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
import {
  claimTestnetAgentFunds,
  runDirectSession,
  FLOP_NETWORK_PROFILES,
  FLOP_SS58_FORMAT,
} from "@flop-labs/sdk";

const TESTNET = FLOP_NETWORK_PROFILES.testnet;
const SCRIPT_VERSION = "v4.5";
const SCRIPT_CHANGELOG = "小单禁止占用14B/32B大模型矿工槽位 + 修复tierTag未定义调度异常";
const PICKER_BASE = "https://live.138-201-203-184.sslip.io";
const FLOPMESH_MINERS_URL = "https://flopmesh.com/api/miners";
const FLOPMESH_INDEXER_URL = "https://flopmesh.com";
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
const BASE_CHANNEL_FEE_FLOP = 0.025;
const MAX_MINER_CONCURRENCY = 3;
const MAX_TOTAL_INFERENCES = 6;
const MIN_INFER_FLOP = 0.60;

const LARGE_PROMPTS = [
  "In the context of high-throughput WAN data transfers over variable-latency links, provide a comprehensive technical analysis of TCP congestion control comparing CUBIC and BBR: (1) core control-loop principles (loss-based cwnd vs. BtlBw/RTprop pacing), (2) state machine and phase transitions, (3) edge cases under shallow buffers, Wi-Fi jitter, and competing loss-based flows, (4) fairness and latency-throughput trade-offs, and (5) real-world CDN/datacenter tuning practices. /no_think",
  "From a bioenergetics and systems-biology perspective, detail the complete biochemical process of oxygenic photosynthesis: (1) light-dependent reactions across Photosystem II, cytochrome b6f, and Photosystem I, (2) chemiosmotic ATP synthesis and NADPH generation, (3) the three phases of the Calvin-Benson cycle (carboxylation, reduction, regeneration), (4) photorespiration trade-offs under heat/drought stress, and (5) C4 and CAM evolutionary adaptations. /no_think",
  "Acting as a database storage engine architect, compare B-tree and LSM-tree engines for write-heavy vs. read-heavy OLTP workloads: (1) on-disk page/SSTable layouts and WAL recovery, (2) read, write, and space amplification mechanics, (3) compaction strategies (size-tiered vs. leveled) and tail-latency spikes, (4) concurrency control and range-scan trade-offs, and (5) production tuning examples (e.g., InnoDB vs. RocksDB). /no_think",
  "Analyze the civil and hydraulic engineering principles behind Roman aqueducts: (1) surveying and maintaining sub-percent gravity gradients over tens of kilometers, (2) inverted siphons, header tanks, and pressure management across valleys, (3) settling basins, castella distribution hubs, and flow-rate regulation, (4) material choices (opus caementicium, terracotta, lead) and mineral scaling maintenance, and (5) lessons for modern gravity-fed water infrastructure. /no_think",
  "Provide an electrochemistry-focused breakdown of lithium-ion batteries: (1) intercalation physics and ion transport across cathode, separator, and anode during charge/discharge, (2) SEI layer formation and electrolyte stability windows, (3) primary degradation pathways (lithium plating, cathode cracking, transition-metal dissolution), (4) thermal runaway kinetics and BMS trade-offs, and (5) fast-charging engineering mitigations in EV packs. /no_think",
  "Analyze the bullwhip effect in multi-echelon global supply chains: (1) mathematical drivers of demand-variance amplification from retail to raw suppliers, (2) operational causes (order batching, price promotions, rationing gaming, lead-time delays), (3) inventory vs. stockout cost trade-offs, (4) information-sharing and VMI/EDLP countermeasures, and (5) a concrete implementation blueprint for a semiconductor or FMCG supply network. /no_think",
  "Deliver a protocol-level deep dive into HTTP/3 and QUIC: (1) UDP encapsulation, packet-header encryption, and elimination of TCP head-of-line blocking, (2) stream multiplexing, flow control, and 0-RTT/1-RTT cryptographic handshake mechanics, (3) connection migration via Connection IDs across NAT rebinding, (4) edge cases with middlebox UDP throttling and CPU overhead, and (5) deployment strategies for mobile-first edge proxies. /no_think",
  "Explain CRISPR-Cas9 genome editing at the molecular and cellular engineering level: (1) PAM recognition, R-loop formation, and HNH/RuvC nuclease cleavage mechanics, (2) NHEJ vs. HDR DNA-repair pathway competition and cell-cycle constraints, (3) off-target cleavage determinants and high-fidelity Cas9 variants, (4) delivery vector trade-offs (AAV, LNP, RNP), and (5) clinical manufacturing and quality-control considerations. /no_think",
  "Examine human sleep architecture and circadian neurobiology: (1) two-process model (Process S adenosine pressure vs. Process C SCN melatonin rhythm), (2) electrophysiological signatures of N1, N2, N3 slow-wave, and REM stages, (3) synaptic homeostasis and hippocampal-neocortical memory consolidation, (4) consequences of sleep debt and circadian misalignment, and (5) evidence-based clinical interventions for shift-work disorder. /no_think",
  "Provide a cryptographic systems analysis of zk-SNARKs: (1) arithmetization from general programs to R1CS/Plonkish constraints, (2) polynomial commitment schemes (KZG vs. IPA/FRI) and trusted-setup trade-offs, (3) prover vs. verifier asymptotic complexity and memory bottlenecks, (4) soundness, zero-knowledge, and recursion edge cases, and (5) practical engineering patterns in L2 rollups and private identity proofs. /no_think",
  "Explain the physical oceanography of global thermohaline circulation (AMOC): (1) density-driven deep-water formation via surface cooling and brine rejection, (2) geostrophic balance, upwelling zones, and heat/carbon transport budgets, (3) freshwater-forcing tipping points and hysteresis behavior, (4) paleoclimate evidence and coupled-model uncertainty, and (5) regional impacts on European temperatures, monsoons, and sea-level anomalies. /no_think",
  "Analyze concert hall acoustic engineering for symphonic performance: (1) early lateral reflections, interaural cross-correlation, and envelopment, (2) Sabine/Eyring reverberation time (RT60) modeling across frequency bands, (3) quadratic-residue diffusers, canopy reflectors, and bass-trap placement, (4) trade-offs between clarity (C80) and warmth in shoebox vs. vineyard geometries, and (5) measurable commissioning tests for a 2,000-seat hall. /no_think",
  "Walk through an optimizing compiler backend pipeline for modern superscalar CPUs: (1) SSA-form IR construction, dominance frontiers, and peephole/GVN passes, (2) loop-invariant code motion, vectorization, and alias-analysis limits, (3) instruction selection via DAG/tree pattern matching, (4) graph-coloring vs. linear-scan register allocation and spilling trade-offs, and (5) ABI calling-convention and PGO deployment in LLVM-style toolchains. /no_think",
  "Evaluate urban heat island (UHI) thermodynamics and mitigation engineering: (1) surface energy balance (albedo, thermal admittance, canyon geometry, anthropogenic heat), (2) boundary-layer inversion and nocturnal cooling deficits, (3) comparative efficacy of cool roofs, urban forestry evapotranspiration, and permeable pavements, (4) winter heating penalty and maintenance trade-offs, and (5) municipal zoning and sensor-network validation. /no_think",
  "Detail the food-chemistry and thermodynamics of specialty coffee roasting: (1) endothermic drying phase, Maillard reaction pathways, and Strecker aldehyde formation, (2) caramelization vs. pyrolysis and exothermic first/second crack transitions, (3) heat-transfer balance (convection vs. conduction) and bean-density effects, (4) roast-defect edge cases (baking, tipping, scorching), and (5) RoR-curve profiling for consistent espresso extraction. /no_think",
  "Analyze behavioral economics in retail and institutional financial decision-making: (1) prospect theory value function, loss aversion, and reference-point adaptation, (2) anchoring, availability heuristic, and disposition effect mechanisms, (3) market-level anomalies (momentum, overreaction, volatility clustering), (4) debiasing guardrails vs. paternalistic friction trade-offs, and (5) practical portfolio-rebalancing and IPS rules. /no_think",
  "Explain orbital mechanics for Earth-observation and communications constellations: (1) Keplerian elements, vis-viva equation, and delta-v budgets, (2) Hohmann vs. bi-elliptic transfers and plane-change inclination costs, (3) LEO sun-synchronous, MEO navigation, and GEO station-keeping perturbations (J2, drag, solar radiation), (4) collision-avoidance and deorbiting trade-offs, and (5) constellation phasing for continuous global coverage. /no_think",
  "Detail the cellular and molecular mechanisms of human adaptive immunity: (1) V(D)J recombination and central tolerance in thymus and bone marrow, (2) MHC-I/II antigen presentation and T-cell co-stimulation checkpoints, (3) B-cell germinal-center affinity maturation and class-switch recombination, (4) exhaustion, autoimmunity, and cytokine-storm edge cases, and (5) engineering applications in CAR-T and bispecific antibodies. /no_think",
  "Analyze industrial seawater reverse osmosis (SWRO) desalination plants: (1) osmotic pressure thermodynamics and polyamide thin-film composite membrane transport, (2) pretreatment (DAF, ultrafiltration) to prevent biofouling and scaling, (3) isobaric energy-recovery devices (PX) and specific-energy-consumption limits, (4) brine-disposal environmental trade-offs, and (5) operational CIP cleaning schedules and membrane replacement economics. /no_think",
  "Explain modern multicore CPU memory hierarchies: (1) L1/L2/L3 cache geometry, set-associativity, VIPT indexing, and TLB shootdowns, (2) MESI/MOESI cache-coherence protocols and false-sharing bottlenecks, (3) hardware prefetching, store buffers, and memory-ordering models (TSO vs. weak), (4) NUMA latency and bandwidth saturation trade-offs, and (5) lock-free data-structure alignment techniques in low-latency systems. /no_think",
  "Provide a geodynamic analysis of plate tectonics: (1) mantle convection, slab pull, and ridge push driving forces, (2) subduction-zone dehydration melting, arc volcanism, and megathrust seismicity, (3) mid-ocean ridge seafloor spreading and magnetic striping, (4) continental collision, delamination, andWilson-cycle edge cases, and (5) GNSS/InSAR geodetic monitoring of strain accumulation. /no_think",
  "Analyze central bank monetary policy transmission mechanisms: (1) policy-rate corridors (IORB, ON RRP) and open-market liquidity operations, (2) yield-curve expectations, credit-channel lending, and exchange-rate pass-through, (3) zero-lower-bound constraints, QE/QT balance-sheet mechanics, and fiscal dominance risks, (4) inflation-output gap trade-offs and Taylor-rule limits, and (5) real-world communication and forward-guidance execution. /no_think",
  "Explain the microbiology and biochemistry of artisan sourdough fermentation: (1) symbiotic metabolism between wild yeasts (Saccharomyces/Kazachstania) and heterofermentative lactic acid bacteria, (2) maltose partitioning, lactic-to-acetic acid ratios, and phytase activation, (3) gluten network proteolysis vs. gas-retention rheology, (4) temperature, hydration, and inoculation-rate edge cases, and (5) bakery-scale starter maintenance protocols. /no_think",
  "Analyze the aerodynamics and control of utility-scale horizontal-axis wind turbines: (1) blade-element momentum theory, lift-to-drag optimization, and tip-speed ratio, (2) Betz limit derivation and wake-expansion losses, (3) collective/individual pitch control and generator-torque regions, (4) aeroelastic flutter, icing, and array-wake turbulence trade-offs, and (5) LIDAR-assisted feedforward load-mitigation in offshore turbines. /no_think",
  "Detail long-haul optical fiber communications engineering: (1) step-index vs. graded-index total internal reflection and modal/chromatic dispersion, (2) DWDM channel grids, coherent QAM modulation, and DSP equalization, (3) EDFA erbium-doped amplification, ASE noise figure, and nonlinear Kerr/SPM limits, (4) fiber-cut restoration and latency-vs-reach trade-offs, and (5) submarine repeatered link budgeting. /no_think",
  "Explain modern air traffic control (ATC) airspace management: (1) sectorization (tower, TRACON, en-route ARTCC) and RVSM vertical/lateral separation minima, (2) radar/ADS-B surveillance fusion and conflict-probe algorithms, (3) ILS/RNP instrument approaches and wake-turbulence spacing, (4) convective-weather rerouting and ground-delay program trade-offs, and (5) CPDLC datalink and trajectory-based operations in congested hubs. /no_think",
  "Analyze Baroque counterpoint and voice-leading architecture: (1) species counterpoint rules, contrary/oblique motion, and tritone/parallel-fifth avoidance, (2) fugal exposition (subject, tonal/real answer, countersubject) and stretto mechanics, (3) dissonance treatment (suspensions, passing tones, appoggiaturas) and cadence hierarchies, (4) invertible counterpoint and harmonic-rhythm trade-offs, and (5) analytical breakdown of a Bach-style four-voice fugue. /no_think",
  "Examine wildfire ecology and forest-management trade-offs: (1) fire-regime triangles (fuel, weather, topography) and pyro-ecophysiology of serotinous conifers, (2) ladder-fuel accumulation under decades of total fire suppression, (3) prescribed-burn prescriptions, mechanical thinning, and smoke-shed constraints, (4) biodiversity vs. wildland-urban-interface (WUI) protection trade-offs, and (5) satellite active-fire monitoring and fuel-moisture modeling. /no_think",
  "Explain mRNA-LNP vaccine platform engineering: (1) 5'-cap, UTR optimization, N1-methylpseudouridine modification, and poly(A) tail design, (2) ionizable-lipid LNP self-assembly, endosomal escape, and innate-immune reactogenicity, (3) ribosome translation, MHC presentation, and germinal-center B-cell durability, (4) cold-chain stability and variant-update speed trade-offs, and (5) scalable in-vitro transcription and tangential-flow purification. /no_think",
  "Analyze geothermal power-plant thermodynamics: (1) dry-steam, single/double-flash, and organic Rankine binary-cycle architectures, (2) reservoir enthalpy, non-condensable gas handling, and silica/calcite scaling chemistry, (3) reinjection pressure-maintenance and induced-seismicity edge cases, (4) baseload capacity-factor vs. exploration-drilling risk trade-offs, and (5) Enhanced Geothermal Systems (EGS) hydraulic stimulation design. /no_think",
  "Provide a distributed-systems deep dive into the Raft consensus algorithm: (1) leader election, randomized election timeouts, and split-vote recovery, (2) log-replication invariants, commit-index safety, and Log Matching property, (3) network-partition, asymmetric-link, and stale-leader linearizability edge cases, (4) joint-consensus membership changes and log-compaction snapshot trade-offs, and (5) production optimizations (PreVote, ReadIndex, batching) in etcd/TiKV. /no_think",
  "Analyze soil microbiome biogeochemistry in agroecosystems: (1) nitrogen fixation, nitrification, denitrification, and phosphorus solubilization pathways, (2) arbuscular mycorrhizal fungal hyphal networks and carbon-for-nutrient trade, (3) rhizosphere exudate signaling and aggregate-carbon stabilization, (4) tillage, synthetic-fertilizer, and drought-stress disruption edge cases, and (5) cover-cropping and bio-inoculant field-trial design. /no_think",
  "Explain dual-polarization Doppler weather radar physics: (1) pulse-repetition frequency (PRF), range-folding vs. Nyquist velocity ambiguity trade-offs, (2) reflectivity (Z), radial velocity (V), spectrum width, and ZDR/KDP hydrometeor classification, (3) mesocyclone rotational couplets, hook echoes, and tornado debris signatures, (4) beam-blockage, bright-band, and ground-clutter edge cases, and (5) phased-array radar scanning for rapid severe-storm warnings. /no_think",
  "Detail high-fire ceramic glaze chemistry and kiln-atmosphere engineering: (1) Seger unity molecular formula (silica glass-formers, alumina stabilizers, alkali/alkaline-earth fluxes), (2) eutectic melting behavior and thermal-expansion crazing/shivering control, (3) oxidation vs. reduction firing effects on iron, copper, and cobalt chromophores, (4) crawling, pinholing, and devitrification edge cases, and (5) cone-pack and pyrometer firing-schedule design. /no_think",
  "Analyze Kubernetes-style container orchestration internals: (1) control-plane reconciliation loops (API server, etcd watch, scheduler filtering/scoring), (2) Linux cgroups v2, namespaces, and overlayfs runtime isolation, (3) CNI packet-forwarding, kube-proxy/eBPF service discovery, and readiness-probe rolling updates, (4) thundering-herd, OOM-kill, and split-brain edge cases, and (5) multi-zone PDB/HPA autoscaling in production clusters. /no_think",
  "Examine Gothic cathedral structural engineering: (1) load-path mechanics of pointed arches vs. semicircular Romanesque arches, (2) quadripartite/sexpartite ribbed vaults concentrating thrust onto piers, (3) flying buttress geometry, pinnacle dead-load stabilization, and wind-load resistance, (4) mortar-curing creep, foundation-settlement, and clerestory-glazing trade-offs, and (5) laser-scan structural-health monitoring in historic preservation. /no_think",
  "Analyze coral-holobiont physiology and bleaching dynamics: (1) dinoflagellate (Symbiodiniaceae) photosynthate translocation and host nitrogen-limitation control, (2) thermal/irradiance photoinhibition, ROS accumulation, and symbiont expulsion cascade, (3) ocean acidification impacts on aragonite saturation and calcification energetics, (4) heat-tolerant clade shuffling vs. growth-rate trade-offs, and (5) reef-restoration microfragmentation and shading trials. /no_think",
  "Provide a cryptographic and performance breakdown of TLS 1.3: (1) ephemeral ECDHE key exchange, HKDF key-schedule derivation, and elimination of static RSA, (2) AEAD cipher suites (AES-GCM, ChaCha20-Poly1305) and record-layer nonce construction, (3) 1-RTT handshake, PSK 0-RTT replay-attack risks, and encrypted server certificates, (4) downgrade-protection sentinels and middlebox-compatibility trade-offs, and (5) session-ticket rotation in global load balancers. /no_think",
  "Compare pumped-storage hydroelectricity (PSH) and grid-scale LFP battery energy storage (BESS): (1) round-trip efficiency, ramp-rate response, and synchronous inertia mechanics, (2) capital-cost scaling, reservoir siting, and 4-hour vs. 12-hour duration economics, (3) evaporation, cavitation, and battery-degradation/thermal-management edge cases, (4) black-start capability and frequency-regulation revenue stacking, and (5) hybrid hydro-BESS dispatch optimization. /no_think",
  "Analyze evidence-based typography and legibility engineering across print and HiDPI screens: (1) saccadic eye-movement mechanics, parafoveal preview, and x-height/counter-form recognition, (2) kerning, tracking, measure (characters per line), and leading-ratio optimization, (3) subpixel rendering, font-hinting, and variable-font optical sizing, (4) dark-mode halation, dyslexia-friendly spacing, and WCAG contrast trade-offs, and (5) design-system token standardization. /no_think",
];

const SMALL_PROMPTS = [
  "Explain how DNS resolution translates a domain name into an IP address, covering: (1) recursive resolver vs. root/TLD/authoritative queries, and (2) how TTL caching reduces lookup latency. /no_think",
  "Compare symmetric and asymmetric encryption by explaining: (1) how key sharing differs between AES and RSA/ECC, and (2) why real protocols combine both in hybrid handshakes. /no_think",
  "Explain why the sky appears blue at midday and reddish at sunset, covering: (1) Rayleigh scattering dependence on wavelength, and (2) how atmospheric path length changes at low solar angles. /no_think",
  "Describe how a relational database B-tree index accelerates queries, covering: (1) balanced tree traversal vs. full table scan, and (2) the write-amplification trade-off on INSERT/UPDATE. /no_think",
  "Explain compound interest and compounding frequency by detailing: (1) how interest-on-interest creates exponential growth, and (2) why daily vs. annual compounding changes the effective yield. /no_think",
  "Summarize how a heat pump heats and cools a building, covering: (1) refrigerant phase-change heat absorption/rejection, and (2) why COP exceeds 100% efficiency compared to resistive heaters. /no_think",
  "Compare HTTP GET and POST requests by explaining: (1) idempotency, caching, and parameter placement, and (2) when each method is appropriate in RESTful APIs. /no_think",
  "Describe how vaccine herd immunity protects a community, covering: (1) interruption of transmission chains via the R0 threshold, and (2) why immunocompromised individuals depend on high coverage. /no_think",
  "Explain ocean tides by covering: (1) lunar/solar gravitational gradients and Earth's rotation, and (2) why spring tides exceed neap tides during syzygy vs. quadrature. /no_think",
  "Summarize mitochondrial energy production by explaining: (1) the electron transport chain and proton gradient, and (2) how ATP synthase converts that gradient into cellular ATP. /no_think",
  "Explain automatic garbage collection in managed languages, covering: (1) reachability tracing from GC roots, and (2) the throughput vs. stop-the-world pause-time trade-off. /no_think",
  "Describe how aircraft wings generate lift, covering: (1) angle-of-attack airflow deflection and pressure differential, and (2) why exceeding the critical angle triggers an aerodynamic stall. /no_think",
  "Explain opportunity cost in economics by detailing: (1) the value of the next-best forgone alternative, and (2) a concrete example comparing capital allocation or time-use choices. /no_think",
  "Summarize how public-key digital signatures work, covering: (1) hashing and signing with a private key, and (2) how anyone verifies integrity and non-repudiation with the public key. /no_think",
  "Explain why road salt melts ice, covering: (1) freezing-point depression via solute disruption of crystal formation, and (2) why sodium chloride loses effectiveness in extreme sub-zero cold. /no_think",
  "Compare RAM and NVMe SSD storage by explaining: (1) volatility, latency, and cell physics (DRAM capacitors vs. NAND floating gates), and (2) why operating systems use both in a hierarchy. /no_think",
  "Explain the atmospheric greenhouse effect, covering: (1) transparency to incoming shortwave sunlight vs. absorption of outgoing longwave infrared, and (2) radiative re-emission warming the surface. /no_think",
  "Summarize how a Content Delivery Network (CDN) speeds up websites, covering: (1) geographic edge caching and Anycast routing, and (2) origin-server offload during traffic spikes. /no_think",
  "Explain how yeast leavens bread dough, covering: (1) anaerobic fermentation converting sugars into CO2 and ethanol, and (2) how the elastic gluten network traps gas bubbles during proofing. /no_think",
  "Compare unit testing and integration testing by explaining: (1) isolation with mocks vs. verifying real component boundaries, and (2) how both fit into the testing pyramid. /no_think",
  "Explain how GPS determines position, covering: (1) time-of-flight ranging from at least four satellites, and (2) why a fourth satellite is required to solve receiver clock bias. /no_think",
  "Contrast weather and climate by explaining: (1) short-term atmospheric state vs. 30-year statistical distributions, and (2) why chaotic weather limits 14-day forecasts while climate trends remain predictable. /no_think",
  "Explain cryptographic hash functions by covering: (1) deterministic fixed-length digests and avalanche effect, and (2) why collision resistance is critical for data integrity. /no_think",
  "Describe how active noise-canceling headphones work, covering: (1) external microphones sampling ambient waves, and (2) phase-inverted speaker output creating destructive interference. /no_think",
  "Explain leaf color changes in autumn, covering: (1) chlorophyll's role in light absorption and its breakdown as days shorten, and (2) why underlying carotenoids and newly formed anthocyanins become visible. /no_think",
  "Summarize how load balancers distribute backend traffic, covering: (1) algorithms like round-robin and least-connections, and (2) how health checks automatically isolate failed instances. /no_think",
  "Explain why astronauts float in low Earth orbit, covering: (1) why Earth's gravity is still ~90% as strong at ISS altitude, and (2) how continuous tangential free-fall creates weightlessness. /no_think",
  "Describe milk pasteurization by explaining: (1) targeted heat-time curves (HTST) that inactivate pathogens, and (2) why it preserves flavor and nutrients better than ultra-high-temperature boiling. /no_think",
  "Compare concurrency and parallelism in computing, covering: (1) interleaving multiple tasks on one core vs. simultaneous execution on multiple cores, and (2) a practical I/O-bound vs. CPU-bound example. /no_think",
  "Summarize P-waves and S-waves in earthquakes, covering: (1) compressional vs. shear wave propagation speeds, and (2) how arrival-time differences let seismologists triangulate the epicenter. /no_think",
  "Explain inflation and the Consumer Price Index (CPI), covering: (1) sustained erosion of purchasing power across a basket of goods, and (2) why basket weighting and substitution bias matter. /no_think",
  "Describe how solar PV panels generate electricity, covering: (1) photon excitation of electron-hole pairs across a silicon p-n junction, and (2) why an inverter is needed for AC grid integration. /no_think",
  "Explain why stainless steel resists corrosion, covering: (1) chromium alloying forming a self-healing passive Cr2O3 oxide film, and (2) why chloride-rich environments can still cause pitting. /no_think",
  "Summarize how two-factor authentication (2FA) hardens accounts, covering: (1) combining knowledge (password) with possession (TOTP/FIDO2), and (2) why hardware security keys resist phishing better than SMS. /no_think",
  "Explain bee pollination and agricultural yield, covering: (1) pollen transfer between anthers and stigmas during nectar foraging, and (2) why cross-pollination improves fruit set and genetic diversity. /no_think",
  "Describe how a thermostat maintains room temperature, covering: (1) negative-feedback sensing against a setpoint, and (2) how hysteresis deadbands prevent rapid HVAC short-cycling. /no_think",
  "Compare lossless and lossy compression by explaining: (1) exact bit-level reconstruction (FLAC/ZIP) vs. discarding perceptually redundant data (JPEG/MP3), and (2) when each is preferred. /no_think",
  "Summarize how coral reefs protect coastlines, covering: (1) wave-energy dissipation across shallow reef crests, and (2) why reef degradation increases coastal flooding and beach erosion. /no_think",
  "Explain capillary action in plants, covering: (1) water-molecule cohesion and adhesion to hydrophilic xylem walls, and (2) how surface tension works alongside transpiration pull. /no_think",
  "Describe the role of a reverse proxy in web architecture, covering: (1) TLS termination, request routing, and static caching, and (2) how it shields backend application servers from direct exposure. /no_think",
];

function pickRandomPrompt(isLarge) {
  const pool = isLarge ? LARGE_PROMPTS : SMALL_PROMPTS;
  return pool[Math.floor(Math.random() * pool.length)];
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

async function connectRpcWithTimeout(connectTimeoutMs = 25_000, rpcUrl = TESTNET.rpc, rpcCallTimeoutMs = 120_000) {
  const provider = new WsProvider(rpcUrl, false, {}, rpcCallTimeoutMs);
  try { provider.on("error", () => {}); } catch {}
  let timer;
  try {
    const connectPromise = (async () => {
      await provider.connect();
      return await ApiPromise.create({ provider, noInitWarn: true });
    })();
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`RPC连接超时(${Math.round(connectTimeoutMs / 1000)}s)`)), connectTimeoutMs);
    });
    return await Promise.race([connectPromise, timeoutPromise]);
  } catch (err) {
    try { await provider.disconnect(); } catch {}
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function connectInferRpc(preferredRpc, connectTimeoutMs = 45_000) {
  try {
    return await connectRpcWithTimeout(connectTimeoutMs, TESTNET.rpc, 120_000);
  } catch (e) {
    if (preferredRpc && preferredRpc !== TESTNET.rpc) {
      return await connectRpcWithTimeout(connectTimeoutMs, preferredRpc, 120_000);
    }
    throw e;
  }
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
    const api = await connectRpcWithTimeout(connectTimeoutMs, TESTNET.rpc, 120_000);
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

// ==================== 主控模式：单进程异步代理池 + 统一推理 ====================
async function runMaster() {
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
    ? Math.max(2, Math.min(96, Math.floor(Number(process.env.MAX_INFER))))
    : null;

  const computeAutoInferCap = () => {
    const ramCap =
      sysTotalMemGB < 4.5 ? 5 :
      sysTotalMemGB < 6.5 ? 8 :
      sysTotalMemGB < 10.0 ? 12 :
      sysTotalMemGB < 18.0 ? 20 :
      sysTotalMemGB < 36.0 ? 48 : 48;
    const cpuCap =
      sysCpuThreads <= 2 ? 6 :
      sysCpuThreads <= 4 ? 12 :
      sysCpuThreads <= 8 ? 20 :
      sysCpuThreads <= 16 ? 32 :
      sysCpuThreads <= 32 ? 48 : 48;
    const ipCap = inferViaProxy
      ? (totalIps <= 12 ? Math.max(2, Math.min(6, totalIps)) : Math.min(48, Math.max(6, Math.floor(totalIps * 0.4))))
      : Math.min(16, Math.min(ramCap, cpuCap));
    return Math.max(2, Math.min(ramCap, cpuCap, ipCap));
  };

  const getInferConcurrencyState = () => {
    const hardIpMax = inferViaProxy ? Math.max(2, Math.min(96, totalIps)) : 24;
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

  async function refreshNetworkGas() {
    if (gasRefreshing) return;
    gasRefreshing = true;
    try {
      try {
        const resp = await fetch("https://scfxnodes.com/api/session-offers?limit=1", {
          signal: AbortSignal.timeout(8_000),
        });
        if (resp.ok) {
          const json = await resp.json();
          const fm = Number(json?.feeMultiplier);
          if (Number.isFinite(fm) && fm > 0) {
            networkGasMultiplier = fm;
            scheduleRender();
            return;
          }
        }
      } catch {}
      let api = null;
      try {
        api = await connectRpcWithTimeout(20_000, TESTNET.rpc);
        const raw = await api.query.transactionPayment.nextFeeMultiplier();
        const fm = Number(raw.toString()) / 1e18;
        if (Number.isFinite(fm) && fm > 0) {
          networkGasMultiplier = fm;
          scheduleRender();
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
        const hardMax = inferViaProxy ? Math.max(2, Math.min(96, totalIps)) : 24;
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

  const runProxiedInferenceInChild = (proxyUrl, payload, timeoutMs = 900_000) =>
    new Promise((resolve, reject) => {
      let settled = false;
      let errText = "";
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

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill(); } catch {}
        reject(new Error(`代理推理超时(${Math.round(timeoutMs / 1000)}s)`));
      }, timeoutMs);

      child.stderr.on("data", (d) => {
        errText += d.toString("utf8");
        if (errText.length > 500) errText = errText.slice(-500);
      });

      child.on("message", (msg) => {
        if (settled || !msg) return;
        if (msg.type === "infer_ok") {
          settled = true;
          clearTimeout(timer);
          resolve({ channelId: msg.channelId });
        } else if (msg.type === "infer_err") {
          settled = true;
          clearTimeout(timer);
          reject(new Error(msg.message || "代理推理失败"));
        }
      });

      child.on("exit", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`代理推理子进程退出(code=${code})${errText ? ": " + errText.trim().split(/\r?\n/).pop() : ""}`));
      });

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
    });

  const minerBusyUntil = new Map(); // miner -> timestamp
  const minerFailStats = new Map(); // miner -> { fails: number, lastFailAt: number, severeFails: number }
  const isMinerBusy = (miner) => (minerBusyUntil.get(miner) || 0) > Date.now();
  const getMinerPenaltyScore = (miner) => {
    const st = minerFailStats.get(miner);
    if (!st) return 0;
    const elapsedMin = (Date.now() - st.lastFailAt) / 60_000;
    if (elapsedMin >= 120) {
      minerFailStats.delete(miner);
      return 0;
    }
    const decay = Math.floor(elapsedMin / 30);
    const activeFails = Math.max(0, st.fails - decay);
    const activeSevere = Math.max(0, st.severeFails - decay);
    return activeFails * 10 + activeSevere * 25;
  };
  const recordMinerFailure = (miner, errText = "") => {
    const nowTs = Date.now();
    const prev = minerFailStats.get(miner) || { fails: 0, lastFailAt: nowTs, severeFails: 0 };
    const elapsedMin = (nowTs - prev.lastFailAt) / 60_000;
    const baseFails = elapsedMin >= 90 ? 0 : prev.fails;
    const baseSevere = elapsedMin >= 90 ? 0 : prev.severeFails;
    const isSevere = /timeout|timed out|expireForceOpen|channel|unsettled|acknowledgement|402|403/i.test(errText);
    const fails = baseFails + 1;
    const severeFails = baseSevere + (isSevere ? 1 : 0);
    minerFailStats.set(miner, { fails, lastFailAt: nowTs, severeFails });
    const coolMin = Math.min(60, (isSevere ? 15 : 8) * Math.pow(2, Math.min(3, fails - 1)));
    minerBusyUntil.set(miner, nowTs + coolMin * 60 * 1000);
    return { fails, severeFails, coolMin };
  };
  const recordMinerSuccess = (miner) => {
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
      customMinersCache.list,
      remoteCustomMinersCache.list,
    ];
    for (const list of lists) {
      if (!Array.isArray(list)) continue;
      for (const m of list) {
        if (!m?.miner || byMiner.has(m.miner)) continue;
        const minFlop = Number(m.minFlop ?? m.min_flop ?? m.price ?? 0);
        byMiner.set(m.miner, Number.isFinite(minFlop) ? minFlop : 0);
      }
    }
    let smallAvail = 0, smallBlack = 0, largeAvail = 0, largeBlack = 0;
    for (const [miner, minFlop] of byMiner.entries()) {
      const isBlack = (minerBusyUntil.get(miner) || 0) > nowTs;
      if (minFlop <= 0.95) {
        if (isBlack) smallBlack++;
        else smallAvail++;
      }
      if (minFlop <= 10) {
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
      const [miner, endpoint, model, minFlopRaw, maxConcRaw] = parts;
      const minFlop = Number(minFlopRaw);
      if (!miner || miner.length <= 20 || !endpoint || !endpoint.startsWith("http") || !model || !Number.isFinite(minFlop) || minFlop <= 0) {
        continue;
      }
      const maxConcurrency = Math.max(1, Math.min(5, Number(maxConcRaw) || 2));
      list.push({ miner, endpoint, model, minFlop, maxConcurrency });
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

  async function hasLiveFlopMeshOffer(miner, spendFlop) {
    const t = Date.now();
    const cached = offerAvailabilityCache.get(miner);
    if (cached && t - cached.at < 15_000) {
      return cached.minEscrows.some((v) => v <= spendFlop);
    }
    const minEscrows = [];
    try {
      const resp = await fetch(
        `${FLOPMESH_INDEXER_URL}/api/session-offers?miner=${encodeURIComponent(miner)}&limit=5`,
        { signal: AbortSignal.timeout(8_000) }
      );
      if (resp.ok) {
        const json = await resp.json();
        for (const row of json?.data || []) {
          const o = row?.offer;
          if (!o || o.forward) continue;
          const esc = Number(o.minEscrow) / 1e18;
          if (Number.isFinite(esc) && esc > 0) minEscrows.push(esc);
        }
      }
    } catch {}
    offerAvailabilityCache.set(miner, { at: t, minEscrows });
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
    if (/32b|30b/.test(s)) return 32;
    if (/14b/.test(s)) return 14;
    if (/8b/.test(s)) return 8;
    if (/4b/.test(s)) return 4;
    if (/1\.7b|1\.5b/.test(s)) return 1.7;
    return 5;
  }

  async function pickFromOfficial(spendFlop) {
    const queryFlop = spendFlop < 3.5 ? Math.max(spendFlop, spendFlop >= 0.9 ? 0.9 : spendFlop) : spendFlop;
    const maxConc = spendFlop < 3.5 ? 2 : MAX_MINER_CONCURRENCY;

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
          (spendFlop >= 3.5 || Number(m.minEscrowFlop) <= 0.95) &&
          (spendFlop >= 3.5 || getModelParamScore(m.model) < 14) &&
          !isMinerBusy(m.miner) &&
          !isSelfOrPoolMiner(m.miner) &&
          (minerLocks.get(m.miner)?.size || 0) < maxConc
        );
      const bigPreferred = spendFlop >= 3.5
        ? listCandidates.filter((m) => getModelParamScore(m.model) > 4)
        : listCandidates;
      const officialPool = bigPreferred.length > 0 ? bigPreferred : listCandidates;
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
            maxConcurrency: maxConc,
            maxDurationSeconds: 1800,
          },
          model: best.model,
        };
      }
    }

    // 兜底：若 /api/miners 暂不可用，回退到 4 模型 /pick 接口
    const models = spendFlop >= 3.5
      ? ["qwen/qwen3-32b", "qwen/qwen3-14b", "qwen/qwen3-8b", "qwen/qwen3-4b"]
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
      if (spendFlop < 3.5 && Number(pick.max_flop) > 0.95) continue;
      if (spendFlop < 3.5 && getModelParamScore(model) >= 14) continue;
      if (isMinerBusy(pick.miner)) continue;
      if (isSelfOrPoolMiner(pick.miner)) continue;
      if ((minerLocks.get(pick.miner)?.size || 0) >= maxConc) continue;
      candidates.push({ pick, model });
    }
    if (candidates.length === 0) return null;
    const bigPickPreferred = spendFlop >= 3.5
      ? candidates.filter((c) => getModelParamScore(c.model) > 4)
      : candidates;
    const pickPool = bigPickPreferred.length > 0 ? bigPickPreferred : candidates;
    pickPool.sort((a, b) =>
      (spendFlop >= 3.5 ? getModelParamScore(b.model) - getModelParamScore(a.model) : 0) ||
      (getMinerPenaltyScore(a.pick.miner) - getMinerPenaltyScore(b.pick.miner)) ||
      ((minerLocks.get(a.pick.miner)?.size || 0) - (minerLocks.get(b.pick.miner)?.size || 0)) ||
      (Number(a.pick.waiting || 0) - Number(b.pick.waiting || 0)) ||
      (Number(a.pick.in_progress || 0) - Number(b.pick.in_progress || 0))
    );
    const best = pickPool[0];
    return {
      pick: { ...best.pick, via: "force", source: "", maxConcurrency: maxConc, maxDurationSeconds: 1800 },
      model: best.model,
    };
  }

  function pickFromCustomMiners(spendFlop) {
    const rawCustom = loadCustomMiners()
      .filter((m) => m.minFlop <= spendFlop && (spendFlop >= 3.5 || getModelParamScore(m.model) < 14) && !isMinerBusy(m.miner) && !isSelfOrPoolMiner(m.miner) && (minerLocks.get(m.miner)?.size || 0) < m.maxConcurrency);
    const bigCustom = spendFlop >= 3.5
      ? rawCustom.filter((m) => getModelParamScore(m.model) > 4)
      : rawCustom;
    const customCandidates = (bigCustom.length > 0 ? bigCustom : rawCustom)
      .sort((a, b) =>
        (spendFlop >= 3.5 ? getModelParamScore(b.model) - getModelParamScore(a.model) : 0) ||
        (getMinerPenaltyScore(a.miner) - getMinerPenaltyScore(b.miner)) ||
        ((minerLocks.get(a.miner)?.size || 0) - (minerLocks.get(b.miner)?.size || 0))
      );
    if (customCandidates.length === 0) return null;
    const m = customCandidates[0];
    return {
      pick: {
        miner: m.miner,
        endpoint: m.endpoint,
        model: m.model,
        rpc: TESTNET.rpc,
        via: "auto",
        source: "自定义矿工",
        maxConcurrency: m.maxConcurrency,
      },
      model: m.model,
    };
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
        (minerLocks.get(m.miner)?.size || 0) < (m.offerOnly ? 1 : MAX_MINER_CONCURRENCY)
      );
    const bigMesh = spendFlop >= 3.5
      ? rawMesh.filter((m) => getModelParamScore(m.model) > 4)
      : rawMesh;
    const meshCandidates = (bigMesh.length > 0 ? bigMesh : rawMesh)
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
          minerBusyUntil.set(m.miner, Date.now() + 10 * 60 * 1000);
          continue;
        }
      }
      return {
        pick: {
          miner: m.miner,
          endpoint: m.endpoint,
          model: m.model,
          rpc: TESTNET.rpc,
          indexerUrl: FLOPMESH_INDEXER_URL,
          via: m.offerOnly ? "offer" : "auto",
          source: "FLOPMesh",
          maxConcurrency: m.offerOnly ? 1 : MAX_MINER_CONCURRENCY,
        },
        model: m.model,
      };
    }
    return null;
  }

  async function pickMinerForSpend(spendFlop, allowOfficialStarter = true) {
    if (spendFlop >= 3.5) {
      return (await pickFromFlopMesh(spendFlop))
        || pickFromCustomMiners(spendFlop)
        || (await pickFromOfficial(spendFlop));
    }
    if (allowOfficialStarter) {
      const official = await pickFromOfficial(0.9);
      if (official) official.pick.overrideSpendFlop = 0.9;
      if (official && Number(official.pick.in_progress || 0) <= 25) {
        return official;
      }
      return pickFromCustomMiners(spendFlop)
        || (await pickFromFlopMesh(spendFlop))
        || official;
    }
    return pickFromCustomMiners(spendFlop)
      || (await pickFromFlopMesh(spendFlop))
      || (spendFlop >= 0.8 ? await pickFromOfficial(spendFlop) : null);
  }

  const minerPickGate = createSemaphore(1);

  async function runInferenceTask(walletIdx) {
    let tierTag = "";
    const w = walletMap.get(walletIdx);
    if (!w) return;
    w.status = "inferring";
    w.inferIsLarge = Number(w.free || 0) >= 3.6;
    activeInferCount++;
    scheduleRender();
    const tag = `[号#${w.idx}]`;
    let acquiredMiner = null;
    let acquiredProxyWid = null;
    let proxyTag = "";

    try {
      const status = await getOnChainFreeFlop(w.address);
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
      const baseSmallReserve = gasM >= 5.0 ? 0.16 : gasM >= 2.5 ? 0.10 : 0.08;
      const baseLargeReserve = gasM >= 5.0 ? 0.25 : gasM >= 2.5 ? 0.18 : 0.12;
      const smallReserve = Math.min(0.35, Math.max(baseSmallReserve, Number((estFee * 1.25).toFixed(3))));
      const largeReserve = Math.max(baseLargeReserve, Number((estFee * 1.6).toFixed(3)));
      const canHitOfficialStarter = status.free < 3.6 && status.free >= Number((0.9 + smallReserve).toFixed(4));
      const baseSpendFlop = status.free >= 3.6
        ? Math.min(9.8, Math.floor((status.free - largeReserve) * 10) / 10)
        : Math.max(0.5, Math.min(0.9, Math.floor((status.free - smallReserve) * 100) / 100));

      const alloc = await minerPickGate(async () => {
        const picked = await pickMinerForSpend(baseSpendFlop, canHitOfficialStarter);
        if (!picked) return { reason: "no_miner" };
        const { pick, model } = picked;
        if (pick.miner === w.address || isSelfOrPoolMiner(pick.miner)) return { reason: "no_miner" };
        const maxConc = pick.maxConcurrency || MAX_MINER_CONCURRENCY;
        const mSet = minerLocks.get(pick.miner) || new Set();
        if (mSet.size >= maxConc) return { reason: "miner_full", pick, maxConc };
        const proxyState = inferViaProxy ? pickProxyForInference(Math.max(0, Number(w.idx || 1) - 1)) : null;
        if (inferViaProxy && !proxyState) return { reason: "no_proxy" };
        mSet.add(w.idx);
        minerLocks.set(pick.miner, mSet);
        acquiredMiner = pick.miner;
        if (proxyState) {
          busyInferIps.add(proxyState.wid);
          acquiredProxyWid = proxyState.wid;
          proxyState.lastInferAt = Date.now();
          proxyTag = `[借IP${String(proxyState.wid).padStart(2, "0")}]`;
        }
        return { reason: "ok", pick, model, proxyState };
      });

      if (alloc.reason === "no_miner") {
        w.status = "funded";
        inferenceQueue.push({ walletIdx: w.idx, readyAt: Date.now() + 2 * 60 * 1000 });
        masterLog(`${tag} 暂无可用 ${baseSpendFlop} FLOP 矿工名额${!canHitOfficialStarter && status.free < 3.6 ? ` (当前Gas ${gasM.toFixed(1)}x，暂不强冲0.9官方单)` : ""}，2m 后复查`);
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

      const maxTokens = spendFlop >= 3.5 ? 640 : 256;
      const prompt = pickRandomPrompt(spendFlop >= 3.5);

      const srcTag = pick.source ? `[${pick.source}]` : "";
      const isLargeOrder = spendFlop >= 3.5;
      tierTag = isLargeOrder ? "[大单]" : "";
      const selectTag = isLargeOrder ? " ☆" : "";
      const doneTag = isLargeOrder ? " ★" : "";
      masterLog(`${tag}${proxyTag}${srcTag}${selectTag} 选中矿工 ${pick.miner} (${model}, ${spendFlop} FLOP, ${maxTokens}t)，发起推理并结算...`, true);
      let api = null;
      try {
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
            rpc: pick.rpc || "",
            via: pick.via || "force",
            ...(pick.indexerUrl ? { indexerUrl: pick.indexerUrl } : {}),
            ...(pick.maxDurationSeconds ? { maxDurationSeconds: pick.maxDurationSeconds } : {}),
          });
        } else {
          api = await connectInferRpc(pick.rpc, 45_000);
          res = await runDirectSession({
            api,
            signer: w.pair,
            miner: pick.miner,
            endpoint: pick.endpoint,
            model: pick.model || model,
            prompt,
            maxFlop: parseFlopToRaw(spendFlop),
            maxTokens,
            via: pick.via || "force",
            ...(pick.indexerUrl ? { indexerUrl: pick.indexerUrl } : {}),
            ...(pick.maxDurationSeconds ? { maxDurationSeconds: pick.maxDurationSeconds } : {}),
          });
        }
        recordMinerSuccess(pick.miner);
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
        const { fails, coolMin } = recordMinerFailure(pick.miner, errText);
        inferenceFailEvents.push(Date.now());
        const penaltyScore = getMinerPenaltyScore(pick.miner);
        masterLog(`${tag}${proxyTag}${srcTag}${tierTag} 推理失败(矿工累计失败${fails}次,拉黑${coolMin}m): ${errText}，复查余额...`, true);
        masterLog(`矿工拉黑/降权: ${pick.miner} | 累计失败${fails}次 · 拉黑${coolMin}m · 降权分${penaltyScore} (${tag}${proxyTag}${srcTag})`, true);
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
      w.status = "funded";
      inferenceQueue.push({ walletIdx: w.idx, readyAt: Date.now() + 120_000 });
      masterLog(`${tag}${proxyTag} 推理调度异常: ${e?.message || e}`);
    } finally {
      w.inferIsLarge = false;
      if (acquiredMiner) minerLocks.get(acquiredMiner)?.delete(w.idx);
      if (acquiredProxyWid) busyInferIps.delete(acquiredProxyWid);
      activeInferCount--;
      scheduleRender();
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

          let method = null;
          if (/force|pending/.test(stLower)) {
            method = "expireForceOpen";
          } else if (stLower === "open") {
            const openedAt = Number(ch.openedAt || 0);
            const maxDuration = Number(ch.sla?.maxDuration ?? ch.sla?.max_duration ?? 1200);
            if (currentBlock > openedAt + maxDuration) {
              method = "timeout";
            }
          }
          if (!method || !api.tx.computeChannel?.[method]) continue;

          try {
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
            const errLine = `[号#${w.idx}] ${method} 暂未退回: ${err?.message || err}`;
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

  setInterval(() => {
    const { effectiveCap } = getInferConcurrencyState();
    if (activeInferCount >= effectiveCap || inferenceQueue.length === 0) return;
    const nowTs = Date.now();
    let launched = 0;
    while (activeInferCount < effectiveCap && launched < 3 && inferenceQueue.length > 0) {
      let pickIdx = -1;
      for (let i = 0; i < inferenceQueue.length; i++) {
        if (inferenceQueue[i].readyAt > nowTs) continue;
        const w = walletMap.get(inferenceQueue[i].walletIdx);
        if (Number(w?.free || 0) >= 3.6) {
          pickIdx = i;
          break;
        }
        if (pickIdx === -1) pickIdx = i;
      }
      if (pickIdx === -1) break;
      const item = inferenceQueue.splice(pickIdx, 1)[0];
      launched++;
      runInferenceTask(item.walletIdx);
    }
  }, 1_500);

  setInterval(recycleCoolingWallets, 60_000);
  setInterval(renderScreen, 1_000);
  backgroundSyncAllVouchers().catch(() => {});
  setInterval(() => backgroundSyncAllVouchers().catch(() => {}), 30 * 60 * 1000);
  refreshRemoteCustomMiners().catch(() => {});
  setInterval(() => refreshRemoteCustomMiners().catch(() => {}), 5 * 60 * 1000);
  refreshNetworkGas().catch(() => {});
  setInterval(() => refreshNetworkGas().catch(() => {}), 60_000);
  setTimeout(() => checkRemoteNewVersion().catch(() => {}), 15_000);
  setInterval(() => checkRemoteNewVersion().catch(() => {}), 15 * 60 * 1000);
  setTimeout(() => rescueLockedChannels().catch(() => {}), 45_000);
  setInterval(() => rescueLockedChannels().catch(() => {}), 10 * 60 * 1000);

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
      const maxPending = 100;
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
              const res = await claimTestnetAgentFunds(w.address, { nonce, sign: (m) => u8aToHex(w.pair.sign(m)) });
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
  setGlobalDispatcher(new ProxyAgent(process.env.PROXY_URL));
  const payload = JSON.parse(process.env.INFER_PAYLOAD || "{}");
  await cryptoWaitReady();
  const keyring = new Keyring({ type: "sr25519", ss58Format: FLOP_SS58_FORMAT });
  const pair = keyring.addFromUri(payload.mnemonic);
  let api = null;
  try {
    api = await connectInferRpc(payload.rpc, 45_000);
    const res = await runDirectSession({
      api,
      signer: pair,
      miner: payload.miner,
      endpoint: payload.endpoint,
      model: payload.model,
      prompt: payload.prompt || pickRandomPrompt(Number(payload.spendFlop) >= 3.5),
      maxFlop: parseFlopToRaw(payload.spendFlop),
      maxTokens: Number(payload.maxTokens) || 256,
      via: payload.via || "force",
      ...(payload.indexerUrl ? { indexerUrl: payload.indexerUrl } : {}),
      ...(payload.maxDurationSeconds ? { maxDurationSeconds: Number(payload.maxDurationSeconds) } : {}),
    });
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
