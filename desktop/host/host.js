/**
 * Agent host for the desktop app.
 *
 * Runs under plain Node (spawned by the Electron main process with
 * `ELECTRON_RUN_AS_NODE=1`), owns one session at a time, and speaks
 * newline-delimited JSON over stdio:
 *
 *   stdin  <- { cmd: "...", ... }
 *   stdout -> { type: "...", ... }
 *
 * The kernel is consumed through its compiled `dist/` modules, never through
 * `src/`: the host adds transport (NDJSON), session bookkeeping (which run is
 * live, which seq has been delivered) and the renderer's protocol vocabulary.
 * Domain behaviour — approvals, permissions, MCP, tools — stays in the kernel.
 */

import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  kernelLoadFailedMessage,
  kernelMissingMessage,
  RESOURCES_PATH_ENV,
  resolveRoots,
} from "./roots.js";
import { SerialBridge, listSerialPorts } from "./serial-bridge.js";
import { subagentSessionDir } from "./subagent-session.js";
import { hooksDefaultPaths, hooksView } from "./hooks-view.js";

const here = path.dirname(fileURLToPath(import.meta.url));
// `distParent` is the directory that holds `dist/` — the checkout root in
// development, `resources/` once packaged. It is resolved rather than assumed
// because the two layouts differ; see `./roots.js` for the precedence and for
// why `process.resourcesPath` is not read here.
//
// The main process passes its `process.resourcesPath` down in an environment
// variable: the host runs with `ELECTRON_RUN_AS_NODE=1` and has no Electron
// API, and the property it *can* see in that mode belongs to the Electron
// installation, not to this app.
const roots = resolveRoots({
  here,
  resourcesPath: process.env[RESOURCES_PATH_ENV],
  env: process.env,
});
const dist = (name) => pathToFileURL(path.join(roots.distDir, name)).href;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

/** One bridge per host process; its events leave through the same `send`. */
const serialBridge = new SerialBridge(send);

function fatal(message) {
  send({ type: "fatal", message });
}

/**
 * `process.exit` does not wait for a pipe write, and a truncated `fatal` reads
 * as no message at all: the parent sees a process that died for no stated
 * reason. Drain stdout, then leave.
 *
 * The returned promise never resolves, and callers must `await` it: the exit
 * runs from a write callback, which is a later turn of the loop, so returning
 * normally would let the module go on importing from a `dist/` just declared
 * absent. Top-level `await` is what stops the rest of the file.
 */
function exitAfterFlush(code) {
  return new Promise(() => {
    process.stdout.write("", () => process.exit(code));
    // A pipe nobody is reading would otherwise hold the process open.
    setTimeout(() => process.exit(code), 1000).unref();
  });
}

// A missing build used to surface as the first dynamic import's module error,
// which names a file the operator never chose and says nothing about the cure.
// Check the entry up front and say what went wrong in the layout they have.
if (!existsSync(roots.entry)) {
  fatal(kernelMissingMessage(roots.form, roots.entry));
  await exitAfterFlush(1);
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// Kernel modules (compiled)
// ---------------------------------------------------------------------------

let kernel;
try {
  const [
    { createSessionRunner },
    { createLogTailEventSource },
    // `readSessionHeader` lives here now: it used to be re-exported by the
    // HTTP layer's `api.js`, which was deleted with the browser form. The one
    // that survived is the checked variant (it also insists on at least one
    // log file), so a session directory with a header but no log reads as
    // corrupt here rather than as an empty conversation.
    {
      readSessionDir,
      readSessionSnapshot,
      readSessionHeader,
      // The generation order (`session.v1.jsonl`, `v2`, …) is the kernel's
      // rule, not the host's: a second copy of that pattern here is a second
      // thing to keep in step with the writer.
      listSessionLogFiles,
      assertGenerationsContiguous,
      // Same decoder the kernel's full reader uses, so "a `\r` before the
      // newline is not part of the line" has one definition.
      decodeEventLine,
    },
    { resolveHarnessHome, legacyHarnessHome },
    // `supportsReasoning` / `isReasoningEffort` are the kernel's own rules for
    // the reasoning parameter; the host reads them rather than keeping a second
    // copy that could drift from what the request actually sends. The four tier
    // exports are the same rule one level up: the six UI tiers and the mapping
    // that turns each of them into a value the request may carry.
    {
      isReasoningEffort,
      loadProviders,
      resolveModelRef,
      supportsReasoning,
      EFFORT_TIERS,
      isEffortTier,
      DEFAULT_EFFORT_MAP,
      resolveEffortTier,
      acceptedEfforts,
      resolveTierAgainst,
      resolveProviderApiKey,
    },
    { isValidSessionId },
    // `resumeSession` is here rather than in the `/compact` batch below because
    // the event pumps need it on every tick: a completion lands after its turn
    // has ended, so writing it into the log means briefly taking the session
    // lock again. Before this import existed the pumps called
    // `kernel.resumeSession` while the `kernel` object never defined it, so
    // every background result took the "session busy" branch — the failure was
    // invisible because it read exactly like the locked case (R3).
    { resumeSession },
    { readSessionMeta },
    {
      readAppConfig,
      readProviders,
      writeMcpServers,
      writePermissionConfig,
      writeProviders,
      writeRunLimits,
    },
    { createSessionAdmin },
    filesApi,
    skillsModule,
    backgroundModule,
    subagentModule,
    hooksModule,
    protocol,
  ] = await Promise.all([
    import(dist("server/runner.js")),
    import(dist("events/log-tail.js")),
    import(dist("session/persistence.js")),
    import(dist("config/harness-home.js")),
    import(dist("config/providers.js")),
    import(dist("session/handle.js")),
    // Namespace not needed: `dist/session/session.js` has shipped since P0, so
    // a missing `resumeSession` is a broken install rather than a stale build,
    // and a hard failure here is the honest answer.
    import(dist("session/session.js")),
    import(dist("session/metadata.js")),
    import(dist("config/app-config.js")),
    import(dist("server/session-admin.js")),
    // Namespace, not destructured names: `listDirectory` / `registerWorkspaceRoot`
    // are newer exports, and a stale `dist/` must not take the whole host down
    // at import time — the handlers report the gap instead.
    import(dist("server/files-api.js")),
    // Same namespace rule, plus a `catch`: `dist/skills/store.js` is newer than
    // most `dist/` trees in the wild, and an un-rebuilt kernel must still boot
    // — the settings page is where the operator fixes that, and it cannot open
    // in a process that exited during startup. The handlers answer "run npm run
    // build" instead of pretending there are no skills.
    import(dist("skills/store.js")).catch(() => undefined),
    // Same namespace rule, plus a `catch`: a `dist/` built before the
    // background terminal landed must still boot — the pump reports the gap
    // instead of the host dying at import time.
    import(dist("tools/background.js")).catch(() => undefined),
    // Same namespace rule, plus a `catch`: `dist/subagent/runner.js` is newer
    // than most `dist/` trees in the wild. A kernel built before the read-only
    // subagent landed still boots; the pump then simply has no queue to drain
    // and says nothing, which is the truth — that kernel never started one.
    import(dist("subagent/runner.js")).catch(() => undefined),
    // Same namespace rule, plus a `catch`: `dist/hooks/config.js` is newer than
    // most `dist/` trees in the wild. The hooks feature itself belongs to the
    // kernel (`runSession` reads the file on every run); this import exists only
    // so `/hook` can show what that reader would see. An un-rebuilt kernel boots
    // and answers "run npm run build" rather than losing the window.
    import(dist("hooks/config.js")).catch(() => undefined),
    import("../renderer/protocol.js"),
  ]);
  kernel = {
    createSessionRunner,
    createLogTailEventSource,
    resumeSession,
    readSessionDir,
    readSessionSnapshot,
    listSessionLogFiles,
    assertGenerationsContiguous,
    decodeEventLine,
    resolveHarnessHome,
    legacyHarnessHome,
    loadProviders,
    resolveModelRef,
    readSessionHeader,
    isValidSessionId,
    readSessionMeta,
    readAppConfig,
    readProviders,
    isReasoningEffort,
    supportsReasoning,
    EFFORT_TIERS,
    isEffortTier,
    DEFAULT_EFFORT_MAP,
    resolveEffortTier,
    // 三级回退的能力层（2026-11-10）。`dist/` 可能是一个早于这些导出的构建，
    // 缺一个名字不该让宿主在启动时炸掉——调用处都带 `typeof === "function"`
    // 守卫，缺了就等于「网关没报能力」，回落到第 3 级。
    acceptedEfforts,
    resolveTierAgainst,
    resolveProviderApiKey,
    // 目录解析在另一个模块，且可能在 import 期缺失（见 `catalogModule`）。
    // 这里用 getter：`kernel` 在本文件靠前处组装，那时 catalogModule 还没 await。
    get extractCatalog() {
      return catalogModule?.extractCatalog;
    },
    get parseCatalogEntry() {
      return catalogModule?.parseCatalogEntry;
    },
    writeMcpServers,
    writePermissionConfig,
    writeProviders,
    writeRunLimits,
    createSessionAdmin,
    filesApi,
    skills: skillsModule,
    background: backgroundModule,
    subagent: subagentModule,
    hooks: hooksModule,
    protocol,
  };
} catch (error) {
  // 形态不同，可采取的行动也不同：开发形态是「去 build」，安装形态是「重装」。
  // 让一个装好的用户去仓库根目录跑 npm run build 是纯粹的误导——他可能根本没有
  // 那棵源码树。
  fatal(kernelLoadFailedMessage(roots.form, error instanceof Error ? error.message : String(error)));
  // Same reason as the entry check above: the message must reach the parent.
  await exitAfterFlush(1);
}

// `hello` is emitted before stdin is read: the renderer uses it to move its
// status line from "starting" to "connecting".
send({ type: "hello" });

// ---------------------------------------------------------------------------
// Model probe (optional module)
// ---------------------------------------------------------------------------

/**
 * The kernel's `probeProvider`, loaded apart from the modules above.
 *
 * `dist/model/probe.js` is newer than the rest of the kernel surface: a
 * `dist/` built before it landed has no such file, and a static import — or a
 * destructured name in the `Promise.all` above — would throw while this
 * process is still starting and take the whole host down. One command the
 * settings page can retry must not cost the operator their window, so the
 * import is namespace-style and its failure is kept for the handler to report.
 *
 * A namespace rather than a named import: a file that exists but does not yet
 * export `probeProvider` has to fail the same way, and an absent export is
 * only visible on the namespace.
 */
const probeModule = await import(dist("model/probe.js")).catch(() => undefined);

/**
 * The kernel's model-catalog parser (`dist/model/catalog.js`).
 *
 * Same namespace rule as `probeModule`: this file is newer than most `dist/`
 * trees, and a host that cannot parse a catalog must still boot — the
 * three-level fallback simply stops at level 2. Read through a getter because
 * `kernel` is assembled before this import resolves.
 */
const catalogModule = await import(dist("model/catalog.js")).catch(() => undefined);

/**
 * The kernel's knowledge-base locator, loaded lazily by `getKb`.
 *
 * Same reasoning as `probeModule`, one step further: `dist/server/kb-locate.js`
 * is newer than most `dist/` trees in the wild, and putting it in the startup
 * `Promise.all` would make an un-rebuilt kernel refuse to boot at all. The
 * settings page can retry this command, so it reports the gap instead.
 */
let kbModulePromise;
function kbModule() {
  kbModulePromise ??= import(dist("server/kb-locate.js")).catch(() => undefined);
  return kbModulePromise;
}

/**
 * The kernel's corpus OTA client, its config reader and its manifest rules,
 * loaded lazily.
 *
 * Same reasoning as `kbModule`, one module further: `dist/corpus/update.js`
 * and `dist/config/corpus-config.js` are newer than most `dist/` trees in the
 * wild, and a kernel built before them must still boot — the knowledge-base
 * page is where the operator reads about the corpus, so it cannot live in a
 * process that died during startup. Each handler answers "run npm run build"
 * instead of taking the window down.
 *
 * All three come from one promise because every corpus answer needs at least
 * two of them: the status reader plus the config loader, and the apply path
 * also parses the manifest it hands back to the kernel.
 */
let corpusModulePromise;
function corpusModule() {
  corpusModulePromise ??= Promise.all([
    import(dist("corpus/update.js")),
    import(dist("config/corpus-config.js")),
    import(dist("corpus/manifest.js")),
  ])
    .then(([update, config, manifest]) => ({ update, config, manifest }))
    .catch(() => undefined);
  return corpusModulePromise;
}

/**
 * The first-run seeding module (`dist/corpus/seed.js`), loaded lazily by the
 * boot sequence.
 *
 * Same stale-`dist/` reasoning as `kbModule`, and here it matters more: seeding
 * runs before the operator has done anything, so an import that threw at boot
 * would take the window down over a feature nobody has asked for yet. A kernel
 * built before seeding landed simply skips it — the knowledge base then behaves
 * exactly as it did before, and `getKb` still answers from whatever `mcp.json`
 * and the checkout hold.
 *
 * `snapshot.js` rides along because the host needs `getKbLayout` to name the
 * two paths `seedKbMcpEntry` writes (`kb/current`, `kb/inbox/_inbox.md`); those
 * must come from the kernel's own layout function rather than being spelled out
 * here, or the OTA writer and the MCP config would disagree about §3's layout.
 */
let seedModulePromise;
function seedModule() {
  seedModulePromise ??= Promise.all([
    import(dist("corpus/seed.js")),
    import(dist("corpus/snapshot.js")),
  ])
    .then(([seed, snapshot]) => ({ seed, snapshot }))
    .catch(() => undefined);
  return seedModulePromise;
}

const CORPUS_CONFIG_FILE = "corpus.json";

/**
 * The kernel's toolchain-pack stack (`dist/packs/*`), loaded lazily by the
 * Tools settings page.
 *
 * Same stale-`dist/` rule as `kbModule`: `dist/packs/` is newer than most
 * `dist/` trees in the wild, and an import that threw at boot would take the
 * window down over a page nobody had opened. The handlers answer "run
 * `npm run build`" instead.
 */
let packsModulePromise;
function packsModule() {
  packsModulePromise ??= Promise.all([
    import(dist("packs/registry.js")),
    import(dist("packs/install.js")),
    import(dist("packs/catalog.js")),
  ])
    .then(([registry, install, catalog]) => ({ registry, install, catalog }))
    .catch(() => undefined);
  return packsModulePromise;
}

/**
 * The keil MCP server's compiled modules that the Tools page borrows:
 * `TOOLCHAIN_INFO` (the kind → label/purpose table the renderer cannot read
 * from TypeScript) and `findUv4` (Keil's registry/TOOLS.INI install discovery —
 * Keil is never on PATH and never a pack).
 *
 * These live under `dist-mcp/`, not `dist/`: they are domain modules with
 * their own build, so the host resolves them off `roots.distParent`. In a
 * checkout that directory exists whenever `npm run build:mcp` has run; a
 * missing table only blanks the Tools page's detection section, it does not
 * take the host down.
 */
const distMcp = (name) => pathToFileURL(path.join(roots.distParent, "dist-mcp", name)).href;
let keilToolchainModulePromise;
function keilToolchainModule() {
  keilToolchainModulePromise ??= Promise.all([
    import(distMcp("keil/toolchain.js")),
    import(distMcp("keil/keilInstall.js")).catch(() => undefined),
  ])
    .then(([toolchain, keilInstall]) => ({ toolchain, keilInstall }))
    .catch(() => undefined);
  return keilToolchainModulePromise;
}

/**
 * Toolchain detection, cached per host process and reset whenever a pack
 * changes (install/remove) — a cache that survived an install would keep
 * reporting the freshly installed compiler as missing.
 */
let toolchainDetectionCache = null;
function resetToolchainDetection() {
  toolchainDetectionCache = null;
}

async function detectToolchainsForPacks(registry) {
  if (toolchainDetectionCache) return toolchainDetectionCache;
  const keil = await keilToolchainModule();
  const packDirs = [];
  try {
    for (const entries of registry.packBinDirs().values()) {
      for (const entry of entries) if (!packDirs.includes(entry.dir)) packDirs.push(entry.dir);
    }
  } catch {
    /* pack 目录列不出来时照样探测 PATH——那是更可信的一半也不能丢 */
  }
  const { detectToolchains } = await import("./toolchains.js");
  toolchainDetectionCache = await detectToolchains({
    packDirs,
    findUv4: typeof keil?.keilInstall?.findUv4 === "function" ? keil.keilInstall.findUv4 : null,
  });
  return toolchainDetectionCache;
}

/**
 * Toolchain-pack install state.
 *
 * Two guards, by design: `packInstallRunning` is this host's own refusal (the
 * command loop must never queue two transactions from one window), and the
 * registry-level `.lock` file is the second one, covering the CLI and a second
 * window — processes this host cannot see. `packAbort` cancels the in-flight
 * install when a new one is requested, same as A's host.
 */
let packAbort = null;
let packInstallRunning = false;

/**
 * The bundled `corpus.json` for this install: the level below
 * `$HARNESS_HOME/corpus.json`, and the one the operator is not supposed to edit.
 *
 * One file path, derived from `roots.distParent` — the same directory the
 * kernel lives in, so there is exactly one layout decision in play:
 *
 * - Packaged, `roots.distParent` is the app's `resources/` directory (contract
 *   §2), and the file sits at its root.
 * - Development (and `HARNESS_KERNEL_ROOT`), it is the checkout root, and the
 *   file lives at `config/corpus.json` — the copy that ships in the repository
 *   so a fresh clone can check for updates without first hand-writing one.
 *
 * A path rather than a directory, because those two shapes differ in their
 * *last* segment, not just their parent: a loader handed a directory would have
 * to know which layout it was looking at, and that is this host's fact, not the
 * loader's.
 *
 * **Testing** can still use `$HARNESS_HOME/corpus.json` (highest precedence) to
 * run the whole check/apply path against a temporary file without touching the
 * bundled one. A `HARNESS_CORPUS_CONFIG` override was considered and rejected:
 * it would have to re-implement `loadCorpusConfig`'s validation here, and two
 * validators for one file will eventually disagree about what "configured"
 * means.
 */
const corpusBundledPath =
  roots.form === "packaged"
    ? path.join(roots.distParent, CORPUS_CONFIG_FILE)
    : path.join(roots.distParent, "config", CORPUS_CONFIG_FILE);

/**
 * Wording for "there is no `corpus.json` at any level".
 *
 * Mirrors `normalizeConfig` in `src/corpus/update.ts`, which produces this
 * sentence when it is handed `config: null`. Kept as a copy rather than
 * obtained by calling the kernel with a null config: that call happens to
 * return before any request today, but a reordering there would turn "opening
 * Settings" into a network call, and the page opening must never reach out.
 */
const CORPUS_CONFIG_MISSING = "没有语料更新配置（corpus.json 缺失），无法检查更新";

/**
 * The manifest the last check verified, so "Update now" does not fetch
 * `latest.json` a second time.
 *
 * Keyed on the config it was verified under (`publicKeyPem` + `updateBaseUrl`):
 * editing either one makes the cached manifest a statement about a different
 * source, and installing it would mean trusting bytes the current config never
 * vouched for.
 */
let corpusManifestCache = null;
/**
 * Corpus commands run one at a time, in arrival order.
 *
 * A queue rather than a "busy" refusal, for two reasons. The commands share
 * `state.json` and the manifest cache, so overlapping them would let one write
 * over the other's result. And the natural sequence a user produces — click
 * Check, then click Update now before the first answer lands — is not an error:
 * the update simply waits for the check that is already fetching the manifest it
 * needs. Refusing it would be a refusal with nothing wrong. A rejected link is
 * swallowed so one failed command cannot poison the queue for every later one.
 */
let corpusQueue = Promise.resolve();

function enqueueCorpus(task) {
  const run = corpusQueue.then(task, task);
  corpusQueue = run.catch(() => undefined);
  return run;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

// `getKb` still wants a checkout root: the default corpus it falls back to is
// `<repoRoot>/mcp-servers/kb/kb`. This is that same directory only in
// development — packaged, it is `resources/`, which holds no corpus, and the
// locator reports the candidates it tried rather than pretending otherwise.
const repoRoot = roots.distParent;

const harnessHome = kernel.resolveHarnessHome();
const sessionsRoot = path.join(harnessHome, "sessions");

let runner;
let eventSource;
let providers = {};
/**
 * Where `providers.json` lives, and why it could not be read.
 *
 * Kept beside the loaded object so the settings page can show the path even
 * when the file is missing or broken — that is exactly when the user needs it.
 */
let providersPath = path.join(harnessHome, "providers.json");
let providersError = "";
let modelRef = "";
let modelList = [];
/**
 * The workspace, or `""` for "the operator has not chosen one".
 *
 * **Not `process.cwd()`.** A packaged app's process starts in its install
 * directory, so seeding this with the process's own directory made the sidebar
 * show `embedded-ai-master-desktop` as if it were someone's project (2026-11-09).
 * The value now comes from `init` alone; absent means the topbar says "choose a
 * folder" and the sidebar says there is nothing yet — which is the truth.
 *
 * `""` is handled throughout: sessions record no workdir, no tree root is
 * registered, and the file tools refuse rather than resolving against the
 * install directory.
 */
let cwd = "";
let locale = "zh";
let mode = "diagnose";
let sessionId = "";
let running = false;
/**
 * Set while the transcript on screen is a subagent's log, `null` otherwise.
 *
 * Kept as its own field rather than reusing `sessionId`: the host's `sessionId`
 * stays on the **parent** the whole time. A subagent session has no runner —
 * its job finished before anybody could open it — so pointing `sessionId` at
 * the child would make the next `prompt` write into a directory nothing is
 * driving. `prompt` refuses while this is non-null instead.
 *
 * Cleared by every path that opens a different transcript (`loadSession`,
 * `newSession`, `forkSession`), because the banner is drawn from it.
 */
let readonlySession = null;
/** The protocol context for the open session; replaced on every new run. */
let ctx = kernel.protocol.createContext();
/** Stream handle for the live run. */
let followAbort;
/** Resolves when the pump ends; kept so tests can await a turn. */
let followTask;
/**
 * Timer that drains finished background jobs into the log.
 *
 * A background job by definition outlives the turn that started it, so this
 * cannot be driven by `follow`: the pump has already returned by the time the
 * job ends. It polls while the host is alive and stops on the same paths that
 * stop following (`stopFollow`, `shutdown`, stdin close).
 */
let backgroundPump;
/**
 * The in-flight `/compact`, if any.
 *
 * Kept apart from `followAbort` because it belongs to no run: `handleAbort`
 * stops this first so a compaction blocked on a slow summary request can be
 * cancelled without pretending a turn was running.
 */
let compactAbort;

/**
 * The kernel modules `/compact` needs, loaded on first use.
 *
 * Deliberately not in the startup `Promise.all`: `dist/context/compact.js`
 * and friends are newer than some `dist/` trees in the wild, and a kernel
 * built before them must still boot. A command the user can retry reports the
 * gap instead of taking the window down (`getKb` / `getTree` do the same).
 *
 * `dist/context/breakdown.js` rides in the same batch and shares its failure
 * mode on purpose: the split is what `/compact` reports afterwards, so a
 * kernel without it would answer with numbers the host could not break down.
 * One "npm run build" message covers both, and the `catch` below stays.
 */
let compactModulesPromise;
function compactModules() {
  compactModulesPromise ??= Promise.all([
    import(dist("config/providers.js")),
    import(dist("model/openai.js")),
    import(dist("session/session.js")),
    import(dist("context/compact.js")),
    import(dist("context/build.js")),
    import(dist("context/breakdown.js")),
    import(dist("model/count.js")),
  ])
    .then(([
      providersModule,
      openaiModule,
      sessionModule,
      compactModule,
      buildModule,
      breakdownModule,
      countModule,
    ]) => ({
      loadProviders: providersModule.loadProviders,
      resolveModelRef: providersModule.resolveModelRef,
      resolveProviderApiKey: providersModule.resolveProviderApiKey,
      resolveContextWindow: providersModule.resolveContextWindow,
      // The stored choice may be a tier (`galaxy`), and the adapter refuses
      // anything outside the protocol vocabulary at construction time. The
      // mapping belongs to the kernel (`resolveEffortTier` reads the model's
      // `effortMap`); the host only asks it.
      isEffortTier: providersModule.isEffortTier,
      resolveEffortTier: providersModule.resolveEffortTier,
      createOpenAIProvider: openaiModule.createOpenAIProvider,
      resumeSession: sessionModule.resumeSession,
      compactSession: compactModule.compactSession,
      buildMessages: buildModule.buildMessages,
      // A namespace member, not a destructured name: an older `dist/` may lack
      // `context/breakdown.js` entirely (the import above rejects and
      // `compactModules()` resolves `undefined`, which the handler reports as
      // "run npm run build"). When the module exists but the export does not,
      // the value is `undefined` and the meter simply carries no split.
      buildContextBreakdown: breakdownModule.buildContextBreakdown,
      heuristicCountTokens: countModule.heuristicCountTokens,
    }))
    .catch(() => undefined);
  return compactModulesPromise;
}

/**
 * Whether the stale-`dist/` warning for file search has been sent.
 *
 * The `@` popup asks once per keystroke; without this flag a kernel missing
 * `searchFilesByName` would emit one notice per character and bury the
 * transcript. One warning per process says the same thing once.
 *
 * The notice is not the whole disclosure (D-184 ②): a user who scrolled past
 * it would then read every empty answer as "no matching file". Every
 * `file_matches` therefore also carries `unavailable: true`, which the popup
 * renders in place — on demand, on each keystroke, without flooding the
 * transcript.
 */
let searchUnavailableWarned = false;

/**
 * How much of one log file is read per `readSync` while deriving a title.
 *
 * A title lives in the first user event, which is near the head of the log;
 * 64 KiB is several turns of headroom and one page-sized read on the sizes
 * this host actually sees.
 */
const TITLE_CHUNK_BYTES = 64 * 1024;
/** A derived title is the first message, cut here and marked with `…`. */
const TITLE_MAX_CHARS = 80;

/**
 * The title the first qualifying `user` event of one log file carries.
 *
 * Reads incrementally and stops at the first hit: the full-log reader this
 * replaces parsed every event of every generation (`readSessionDir`) to reach
 * the same line, which made each sidebar push cost time proportional to the
 * whole conversation. Only a leading slice is touched now.
 *
 * A line that does not parse is **skipped**, not fatal: one bad line further
 * down the log must not cost the row its title (the old behaviour for that
 * shape was to fall back to the id). A read error — the file disappearing
 * under us, a permission change — still ends the derivation; the caller's
 * `try/catch` turns that into the id, which is what it did before.
 *
 * Returns `undefined` when this file holds no qualifying event.
 */
function firstUserTitleIn(file) {
  const fd = openSync(file, "r");
  try {
    // A line's bytes are collected as chunks, never as a decoded string: a
    // multi-byte character can straddle the chunk boundary, and decoding each
    // chunk on its own would turn the halves into replacement characters and
    // lose the line. The pieces are joined only when the newline arrives, so a
    // long line costs one copy rather than one copy per chunk.
    let parts = [];
    let position = 0;
    for (;;) {
      const chunk = Buffer.allocUnsafe(TITLE_CHUNK_BYTES);
      const read = readSync(fd, chunk, 0, TITLE_CHUNK_BYTES, position);
      if (read === 0) break;
      position += read;
      let view = chunk.subarray(0, read);
      for (;;) {
        const newline = view.indexOf(0x0a);
        if (newline < 0) break;
        const head = view.subarray(0, newline);
        const title = titleFromLine(parts.length === 0 ? head : Buffer.concat([...parts, head]));
        parts = [];
        if (title !== undefined) return title;
        view = view.subarray(newline + 1);
      }
      if (view.length > 0) parts.push(view);
    }
    // A log whose last line carries no newline still holds an event; the
    // writer appends one per event, so this is a torn tail rather than the
    // normal shape — parse it anyway when it happens to be complete.
    if (parts.length === 0) return undefined;
    return titleFromLine(parts.length === 1 ? parts[0] : Buffer.concat(parts));
  } finally {
    closeSync(fd);
  }
}

/**
 * The title one log line carries, or `undefined` when it is not a hit.
 *
 * The bytes go through the kernel's own line decoder, which is also what the
 * full reader uses: one definition of "a `\r` before the newline is not part
 * of the line".
 */
function titleFromLine(bytes) {
  const line = kernel.decodeEventLine(bytes);
  if (line.trim() === "") return undefined;
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    // One unreadable line is not an unreadable session; keep looking.
    return undefined;
  }
  if (event?.type !== "user") return undefined;
  const content = event.payload?.content;
  if (typeof content !== "string") return undefined;
  const trimmed = content.trim();
  if (trimmed === "") return undefined;
  return trimmed.length > TITLE_MAX_CHARS
    ? `${trimmed.slice(0, TITLE_MAX_CHARS)}…`
    : trimmed;
}

const sessions = (() => {
  return {
    list() {
      const out = [];
      let entries = [];
      try {
        entries = readdirSync(sessionsRoot, { withFileTypes: true });
      } catch {
        return out;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || !kernel.isValidSessionId(entry.name)) continue;
        const dir = path.join(sessionsRoot, entry.name);
        try {
          const header = kernel.readSessionHeader(dir);
          // A title is operator data kept beside the session, not in the
          // kernel's header: `validateHeader` drops fields it does not know,
          // so writing one there would be silently discarded on the next read.
          const meta = kernel.readSessionMeta(dir);
          out.push({
            id: entry.name,
            createdAt: header.createdAt,
            updatedAt: meta.updatedAt,
            status: header.status,
            ...(header.model === undefined ? {} : { model: header.model }),
            ...(header.workdir === undefined ? {} : { workdir: header.workdir }),
            ...(meta.title === undefined ? {} : { title: meta.title }),
            ...(meta.pinned === undefined ? {} : { pinned: meta.pinned }),
            ...(meta.archived === undefined ? {} : { archived: meta.archived }),
          });
        } catch {
          // A corrupt or unreadable directory is skipped rather than shown as
          // an empty conversation; the renderer gets fewer rows, not fake ones.
        }
      }
      // A renamed or pinned session is newer than a session created after it
      // but never touched; sorting by creation alone buried exactly the
      // conversations the operator had just worked in.
      const stamp = (entry) => entry.updatedAt ?? entry.createdAt;
      out.sort((left, right) => stamp(right).localeCompare(stamp(left)));
      return out;
    },
    detail(id) {
      return kernel.readSessionDir(path.join(sessionsRoot, id));
    },
    /**
     * Read a session whose log may end mid-line.
     *
     * A run killed between `write` and `fsync` leaves a partial last line. The
     * HTTP API tolerates it for open sessions (`allowTrailingPartial`); the
     * desktop host used the strict reader, so the same session opened in the
     * browser and refused to open here.
     */
    async detailTolerant(id) {
      return sessions.detailTolerantDir(path.join(sessionsRoot, id));
    },
    /**
     * The same tolerant read against a directory already resolved.
     *
     * A subagent session is two segments deep and cannot go through the `id`
     * form above; the path is built by `subagentSessionDir` (validated piece by
     * piece) and handed here. Nothing else differs — same checked header, same
     * tolerance for a log that ends mid-line, same error codes.
     */
    async detailTolerantDir(dir) {
      const header = kernel.readSessionHeader(dir);
      const snapshot = await kernel.readSessionSnapshot(dir, { allowTrailingPartial: true });
      return { header, events: snapshot.events };
    },
    /**
     * The title derived from the log, or the id when there is none.
     *
     * Generations are read in order (`session.v1.jsonl`, `v2`, …) and each one
     * only as far as its first qualifying `user` event — see
     * `firstUserTitleIn`. The generation order and the "no gaps" rule are the
     * kernel's own (`listSessionLogFiles` / `assertGenerationsContiguous`), not
     * a second copy kept here: a directory whose `v2` exists without a `v1`
     * is a corrupt session in the kernel's eyes, and its title must not be
     * read past that.
     */
    titleOf(id) {
      try {
        const dir = path.join(sessionsRoot, id);
        const files = kernel.listSessionLogFiles(dir);
        if (files.length === 0) return id;
        kernel.assertGenerationsContiguous(files, dir);
        for (const name of files) {
          const title = firstUserTitleIn(path.join(dir, name));
          if (title !== undefined) return title;
        }
      } catch {
        // Fall through to the id.
      }
      return id;
    },
  };
})();

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

/**
 * The reasoning levels this kernel can send, in menu order.
 *
 * Not `REASONING_EFFORTS` from the kernel: `none` is a real protocol value but
 * a confusing menu row ("no thinking" reads like turning the feature off, and
 * for most models `minimal` is the practical floor), so the picker offers the
 * four levels a model is chosen between. `auto` is the renderer's own sentinel
 * and is not listed here.
 *
 * Since the six tiers landed this list is no longer offered as a menu — the
 * slider sends tiers. It survives as the protocol half of `setEffort`'s accept
 * list and of the refusal message, so a `run.json` written by an older build
 * (or by hand) still applies instead of being rejected as unknown.
 */
const EFFORT_LEVELS = ["minimal", "low", "medium", "high"];

/** The `provider/model` reference the host is currently pointed at. */
function currentModelCfg() {
  try {
    return kernel.resolveModelRef(providers, modelRef).model;
  } catch {
    // No model, or a reference that no longer resolves: nothing is declared.
    return undefined;
  }
}

/**
 * Whether the selected model accepts a reasoning parameter.
 *
 * Delegated to the kernel so the host and the request agree on one rule:
 * `supportsReasoning` is true only when the config says so (`supportsReasoning:
 * true`, or a default `reasoningEffort`), otherwise false. The host's job is to
 * report that answer, not to guess a second one.
 */
function currentModelSupportsReasoning() {
  const cfg = currentModelCfg();
  return cfg === undefined ? false : kernel.supportsReasoning(cfg);
}

function buildModelList(config) {
  const out = [];
  for (const [providerName, provider] of Object.entries(config)) {
    for (const [modelName, model] of Object.entries(provider.models ?? {})) {
      out.push({
        id: `${providerName}/${modelName}`,
        name: modelName,
        contextLength: model.contextWindow,
        supportsTools: true,
        // The file is the only source for this: `GET /v1/models` does not
        // report it, so an undeclared model is honestly "not known to accept
        // one" rather than an assumed true.
        supportsReasoning: kernel.supportsReasoning(model),
        supportsVision: false,
      });
    }
  }
  return out;
}

function baseUrlOf(ref) {
  try {
    return kernel.resolveModelRef(providers, ref).provider.baseUrl;
  } catch {
    return "";
  }
}

/** Saved run limits, re-read whenever the settings save handler runs. */
let runLimits = {
  maxTurns: null,
  maxCostUsd: null,
  timeoutMs: null,
  deadlineMs: null,
  systemPrompt: "",
  reasoningEffortByModel: {},
};

/**
 * The effort choice the operator made for the current model, or "auto".
 *
 * Read from `run.json` (per model reference) rather than localStorage: the
 * choice is part of what a run does, it has to survive a restart, and the
 * renderer's storage is per-window. `auto` is the absence of a record — see
 * `AppRunLimits.reasoningEffortByModel`.
 */
function currentEffort() {
  if (modelRef === "") return "auto";
  const stored = runLimits.reasoningEffortByModel?.[modelRef];
  return typeof stored === "string" ? stored : "auto";
}

/**
 * The effort table, creating it when the loaded config predates the field.
 *
 * A `dist/` built before `AppRunLimits.reasoningEffortByModel` existed returns
 * a `run` object without it, and the host must not crash on that: the settings
 * page is where a stale build gets noticed, and a `setEffort` that throws would
 * take the composer down instead. A missing table is also the honest state —
 * nobody has chosen a level yet.
 */
function effortTable() {
  if (runLimits.reasoningEffortByModel === undefined) {
    runLimits.reasoningEffortByModel = {};
  }
  return runLimits.reasoningEffortByModel;
}

/**
 * The tier's display name, in the one vocabulary this control uses.
 *
 * 2026-11-09 用户决定：「思考强度用英文，不用自动翻译」. These are the strings
 * the host puts on the wire so a client that never loaded the dictionary still
 * gets names. The renderer used to keep its own copy (`EFFORT_TIER_LABELS` in
 * `renderer/effort-tiers.js`); that copy was deleted 2026-11-10 — the labels
 * come from here, through `stops[i].label`, and nowhere else.
 */
const TIER_LABELS = {
  low: "Low",
  medium: "Medium",
  high: "High",
  extra: "Extra",
  max: "Max",
  galaxy: "Galaxy",
};

/**
 * What the effort popover may offer for the selected model.
 *
 * **The track is always the same six stops** (2026-11-10 用户决定：「永远六格，
 * 各家模型适配做映射」). Every stop carries `sends`: the protocol value it
 * resolves to on this model, or `null` when the model accepts nothing at or
 * below that tier. The card prints that value under the tick, which is how the
 * panel discloses that `extra` / `max` / `galaxy` all send `high` by default —
 * without shortening the track, and without a sentence apologising for it.
 *
 * The rules, in order:
 *
 * 1. **The model takes no effort parameter at all** → one stop, labelled `Low`
 *    and frozen. The control stays on screen (2026-11-09 用户要求：思考强度应该
 *    始终显示) but cannot be dragged, because there is nothing to choose.
 * 2. Otherwise → six stops, one per `EFFORT_TIERS` entry, each with its own
 *    `sends`. `auto` is **not** a stop (2026-11-10 「AUTO删掉」): it is the
 *    absence of a choice, and it survives only as the chip's label.
 *
 * `resolved` (tier → protocol value or `null`) and `levels` (all six tier keys)
 * stay: the first is what the host itself uses to build `stops`, the second is
 * what `setEffort` accepts, and an old `run.json` may hold any of them.
 *
 * `default` is the level `auto` will actually send, so the panel can say what
 * the model will do without the operator having to read providers.json.
 */
function effortChoices() {
  const choices = {
    levels: [],
    stops: [],
    resolved: {},
    default: "",
    fixed: "",
    note: "",
    unsupported: false,
  };
  const cfg = currentModelCfg();
  if (cfg === undefined) {
    // No model is different from "this model takes nothing": there is no
    // conversation to set an effort for, and the renderer hides the chip.
    choices.stops = [];
    choices.note = "没有可用模型，无法调整推理强度";
    return choices;
  }
  choices.levels = [...kernel.EFFORT_TIERS];
  // 三级回退的第 1、2 级在核心里：`resolveTierAgainst` 先看网关目录、再看
  // `providers.json` 的 `reasoningLevels`，两级都没有才回落到 `effortMap`
  // （第 3 级）。宿主只负责把目录递进去，不自己判断优先级。
  const capability = catalogFor(modelRef);
  const hasCapability = typeof kernel.resolveTierAgainst === "function";
  for (const tier of kernel.EFFORT_TIERS) {
    // `null` = 这一档在这个模型上没有对应的请求值，不是"发 null"。
    // 旧内核没有 `resolveTierAgainst`，那时退回 `resolveEffortTier`。
    choices.resolved[tier] = hasCapability
      ? kernel.resolveTierAgainst(cfg, tier, capability)
      : kernel.resolveEffortTier(cfg, tier);
  }
  if (typeof cfg.reasoningEffort === "string") choices.default = cfg.reasoningEffort;

  // **"The operator did not declare it" is not the same as "it does not work".**
  //
  // `supportsReasoning` answers only from `providers.json`, which is a hand-
  // written declaration. A gateway that reports `reasoning_efforts` in its
  // catalog knows better than an absent field, so a model with no declaration
  // but a catalog entry gets the catalog's stops (2026-11-10; this is exactly
  // the state the operator's own gateway is in — every model there declares
  // nothing and reports five levels).
  //
  // The explicit `supportsReasoning: false` still wins: that is the operator
  // saying "this one does not take the parameter", which no catalog should
  // override.
  const declared = kernel.supportsReasoning(cfg);
  const capabilitySaysYes = capability?.efforts !== undefined && capability.efforts.length > 0;
  if (!declared && !capabilitySaysYes) {
    // One stop, and its label says what happens rather than what could happen.
    // `unsupported` stays for any renderer-side decision that is not about the
    // slider's length; the flag is a fact about the model, not about this
    // control.
    choices.unsupported = true;
    // 没有 `auto` 之后，「这个模型不吃参数」需要一个还能站住的单选位。
    // 用最低档而不是造一个 `Off`：`Off` 会让轨道多出一格协议里没有的档位，
    // 而 `low` 在这里的真实含义是「只有一档、拖不动」。
    choices.stops = [{ value: "low", label: "Low", sends: null }];
    return choices;
  }

  // **Always six stops, always the same six** (2026-11-10 用户决定：
  // 「永远六格，各家模型适配做映射」).
  //
  // The previous shape drew one stop per distinct value the model could send,
  // so a model with three levels got a three-stop track. That made the control
  // honest but unrecognisable from one model to the next: the same setting was
  // a different-length track depending on which model happened to be selected,
  // and the operator had to relearn the scale on every switch.
  //
  // Now the track is a fixed scale — Low … Galaxy — and the **mapping** adapts
  // per model: each stop resolves through `resolveTierAgainst` to the highest
  // value the model accepts at or below that tier. That is the same rule
  // Claude Code documents ("falls back to the highest supported level at or
  // below the one you set") and it is what makes one fixed scale usable across
  // models with different vocabularies.
  //
  // `sends` travels with each stop so the panel can disclose what a tier
  // actually requests when it differs from the tier's own name — three stops
  // landing on `high` must not look like three different requests.
  // **没有 `auto`**（2026-11-10 用户决定：「AUTO删掉」）。轨道就是六个真实
  // 档位，第一条就是 `low`。"不提要求"这个状态仍然存在（`run.json` 里没有该
  // 模型的条目），只是不再占轨道上的一格。
  choices.stops = [];
  for (const tier of kernel.EFFORT_TIERS) {
    const sends = choices.resolved[tier];
    choices.stops.push({
      value: tier,
      label: TIER_LABELS[tier] ?? tier,
      // `null` = this tier has nothing to send on this model (the gateway
      // accepts nothing at or below it). The stop stays on the track — the
      // scale is fixed — but it is reported as unavailable rather than as a
      // request that will not happen.
      sends: sends === null || sends === undefined ? null : sends,
    });
  }
  return choices;
}


// ---------------------------------------------------------------------------
// Model capability catalog (三级回退的第 1 级)
// ---------------------------------------------------------------------------

/**
 * Capabilities the gateway reported for its models, keyed by model id.
 *
 * `GET /v1/models` is not required by the OpenAI-compatible protocol to say
 * anything about reasoning effort — but some gateways do, and this one does:
 * `reasoning_efforts` / `reasoning_default_effort` / `reasoning_fixed_effort`
 * per model (2026-11-09, measured against the operator's own gateway). Reading
 * it is the difference between offering the five levels a model actually
 * accepts and offering three names that all send `high`.
 *
 * **Absent is not empty.** `undefined` means "the gateway did not say" (fall
 * back to config, then to the default map); an empty entry means it said
 * "no effort levels".
 */
let modelCatalog;

/**
 * Where the fetched catalog is cached, and how long it is trusted.
 *
 * The catalog changes when the operator edits the gateway's model list, which
 * is rare; fetching it on every launch would put a network round-trip in front
 * of the first prompt. A day is short enough that a new model shows up without
 * the operator doing anything, long enough that launches are offline.
 *
 * **Keyed per provider.** One flat map used to hold whatever the *current*
 * provider's catalogue said, so switching from one gateway to another left the
 * second one's models missing until the entry expired (2026-11-10: the
 * operator's DeepSeek key reports three levels, and the panel showed three
 * defaults instead because only the other gateway had ever been fetched).
 */
const CATALOG_CACHE_FILE = "model-catalog.json";

/** The cache file when it predates per-provider keying: one flat map. */
const CATALOG_LEGACY_VERSION = 1;
const CATALOG_CACHE_VERSION = 2;
const CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
/** Nothing the UI waits on: the catalog is an enhancement to `stops`. */
const CATALOG_TIMEOUT_MS = 2000;

function catalogCachePath() {
  return path.join(harnessHome, CATALOG_CACHE_FILE);
}

/**
 * The cached catalogue for one provider, or `undefined` when that provider has
 * no fresh entry.
 *
 * The file is `{ version: 2, providers: { <providerName>: { fetchedAt, models } } }`.
 * A version-1 file (one flat `models` map) is treated as absent: it does not
 * say which gateway its entries came from, and guessing would hand a model's
 * capability to the wrong provider.
 */
function readCachedCatalog(providerName) {
  try {
    const text = readFileSync(catalogCachePath(), "utf8");
    const parsed = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    if (Number(parsed.version) !== CATALOG_CACHE_VERSION) return undefined;
    const providersCache = parsed.providers;
    if (typeof providersCache !== "object" || providersCache === null) return undefined;
    const entry = providersCache[providerName];
    if (typeof entry !== "object" || entry === null) return undefined;
    const fetchedAt = Number(entry.fetchedAt);
    if (!Number.isFinite(fetchedAt) || Date.now() - fetchedAt > CATALOG_TTL_MS) return undefined;
    const models = entry.models;
    if (typeof models !== "object" || models === null) return undefined;
    return models;
  } catch {
    // Missing, unreadable or malformed: all three mean "no cache", and none of
    // them is worth a notice — the catalog is an enhancement, not a setting.
    return undefined;
  }
}

/** Read the whole cache file as an object, or an empty skeleton. */
function readCatalogFile() {
  try {
    const parsed = JSON.parse(readFileSync(catalogCachePath(), "utf8"));
    if (typeof parsed === "object" && parsed !== null
      && Number(parsed.version) === CATALOG_CACHE_VERSION
      && typeof parsed.providers === "object" && parsed.providers !== null) {
      return parsed;
    }
  } catch {
    /* fall through to a fresh skeleton */
  }
  return { version: CATALOG_CACHE_VERSION, providers: {} };
}

/** Store one provider's catalogue, keeping every other provider's entry. */
async function writeCachedCatalog(providerName, models) {
  try {
    const file = readCatalogFile();
    file.providers[providerName] = { fetchedAt: Date.now(), models };
    await writeFile(catalogCachePath(), JSON.stringify(file), "utf8");
  } catch {
    // A cache that cannot be written costs one network call next launch.
  }
}

/**
 * Fetch the gateway's model catalog and keep only the capability fields.
 *
 * Quiet on every failure: an unreachable gateway, a 401, a gateway that lists
 * models without capability fields — all of them mean "no catalog", and the
 * three-level fallback already handles that. A notice here would fire on every
 * launch for every operator whose gateway does not implement the extension.
 */
async function fetchCatalog(provider) {
  const parseCatalog = kernel.extractCatalog;
  if (typeof parseCatalog !== "function") return undefined;
  const apiKey = typeof kernel.resolveProviderApiKey === "function"
    ? kernel.resolveProviderApiKey(provider)
    : undefined;
  const base = String(provider.baseUrl ?? "").replace(/\/+$/, "");
  if (base === "") return undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CATALOG_TIMEOUT_MS);
  try {
    const response = await fetch(`${base}/models`, {
      headers: apiKey === undefined ? {} : { Authorization: `Bearer ${apiKey}` },
      signal: controller.signal,
    });
    if (!response.ok) return undefined;
    const payload = await response.json();
    const extracted = parseCatalog(payload);
    if (extracted === undefined) return undefined;
    // A Map is not JSON; the cache stores a plain object.
    return Object.fromEntries(extracted);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Make sure `modelCatalog` reflects the operator's gateway.
 *
 * Order: memory → disk cache → network. The first two are synchronous from the
 * caller's point of view; the network path is awaited by `init` only after
 * `ready`, so a slow gateway delays nothing the window waits on. When the
 * network answer differs from what the handshake used, a fresh `state` is sent
 * so the panel's stop list catches up without the operator reopening it.
 */
/**
 * 每次「哪个 provider 是当前的」发生变化就 +1。
 *
 * 抓目录是异步的，而换模型 / 改配置都可能在它飞行途中发生。没有这个代次，
 * 先发出的那次请求会用**旧 provider** 的能力表覆盖掉新的（2026-11-10 实测：
 * 从 `wb` 切到 `deepseek` 后，面板仍显示前者的五档）。响应回来时代次不符就
 * 丢弃——**不写内存、也不写缓存**，缓存按 provider 分开，那一次的结果仍然
 * 属于它自己的 provider，可以照写。
 */
let catalogGeneration = 0;

/** 让在途的抓取作废。换模型 / 改配置时调用。 */
function invalidateCatalog() {
  catalogGeneration += 1;
  modelCatalog = undefined;
}

async function refreshCatalog({ force = false } = {}) {
  if (modelCatalog !== undefined && !force) return modelCatalog;
  const generation = catalogGeneration;
  let resolved;
  try {
    resolved = kernel.resolveModelRef(providers, modelRef);
  } catch {
    // No resolved model means no provider to ask. An empty catalog is the
    // honest answer; the fallback levels still work.
    if (generation === catalogGeneration) modelCatalog = {};
    return modelCatalog ?? {};
  }
  const { provider, providerName } = resolved;
  const cached = force ? undefined : readCachedCatalog(providerName);
  if (cached !== undefined) {
    if (generation === catalogGeneration) modelCatalog = cached;
    return cached;
  }
  const fetched = await fetchCatalog(provider);
  // 缓存仍然写：它按 provider 分开，这一份属于刚问的那个网关，谁在用它
  // 是另一回事。
  if (fetched !== undefined) await writeCachedCatalog(providerName, fetched);
  if (generation !== catalogGeneration) {
    // 期间换过 provider：这次结果已经过时，不写回内存。
    return modelCatalog ?? {};
  }
  modelCatalog = fetched ?? {};
  return modelCatalog;
}

/**
 * The gateway's capability record for a `provider/model` reference, if any.
 *
 * **The catalog is keyed by the gateway's own id, not by our `provider/model`
 * reference.** `GET /v1/models` knows nothing about our provider prefix; it
 * calls the model `flash` while the composer calls it `gw/flash`. Looking up
 * the full reference would silently find nothing — every model would fall back
 * to level 3 and the catalog would look like it was never fetched.
 *
 * Both forms are tried, bare id first: a gateway whose ids happen to contain a
 * slash would otherwise never be found by the reference lookup.
 */
function catalogFor(ref) {
  if (modelCatalog === undefined) return undefined;
  const slash = ref.indexOf("/");
  const bare = slash >= 0 ? ref.slice(slash + 1) : ref;
  const entry = modelCatalog[bare] ?? modelCatalog[ref];
  if (entry === undefined) return undefined;
  // The cache round-trip turns the capability object into plain JSON; the
  // kernel's parser is what normalizes strings/objects and field aliases, so
  // feeding the raw entry back through it keeps one definition of the shape.
  return typeof kernel.parseCatalogEntry === "function" ? kernel.parseCatalogEntry(entry) : undefined;
}

/**
 * The effort override to hand this run, already folded to a protocol value.
 *
 * Empty for `auto` (send nothing). A protocol value goes as itself. A **tier**
 * goes through `resolveTierAgainst` with this model's capability, so the
 * catalog actually reaches the request — `runSession` cannot do it, it never
 * sees the catalog. Falling back to `resolveEffortTier` when the kernel is too
 * old keeps a stale `dist/` working at level 3.
 */
function reasoningEffortOption() {
  const stored = currentEffort();
  if (stored === "auto") return {};
  if (!kernel.isEffortTier(stored)) return { reasoningEffort: stored };
  const cfg = currentModelCfg();
  if (cfg === undefined) return {};
  const capability = catalogFor(modelRef);
  const folded = typeof kernel.resolveTierAgainst === "function"
    ? kernel.resolveTierAgainst(cfg, stored, capability)
    : kernel.resolveEffortTier(cfg, stored);
  // `null` = this tier has no request value on this model. Sending nothing is
  // the honest outcome; the panel does not offer that tier in the first place,
  // so this only happens for a `run.json` written under another model.
  return folded === null || folded === undefined ? {} : { reasoningEffort: folded };
}

/**
 * The limits to hand this run.
 *
 * `null` means "not set", not "zero": sending `maxCostUsd: null` would fail
 * the runner's number check, and sending 0 would stop the loop before its
 * first turn. Unset fields are omitted so the kernel defaults apply — which
 * for `maxTurns` means no cap at all, not a hidden number.
 */
function runLimitOptions() {
  return {
    ...(typeof runLimits.maxTurns === "number"
      && Number.isFinite(runLimits.maxTurns)
      && runLimits.maxTurns > 0
      ? { maxTurns: runLimits.maxTurns }
      : {}),
    ...(runLimits.maxCostUsd === null ? {} : { maxCostUsd: runLimits.maxCostUsd }),
    ...(runLimits.timeoutMs === null ? {} : { timeoutMs: runLimits.timeoutMs }),
    // Wall-clock cap for the whole run, not the per-call `timeoutMs`. Unset is
    // the common case; the kernel treats a missing field as "no limit".
    ...(runLimits.deadlineMs === null || runLimits.deadlineMs === undefined
      ? {}
      : { deadlineMs: runLimits.deadlineMs }),
    ...(runLimits.systemPrompt === "" ? {} : { systemPrompt: runLimits.systemPrompt }),
    // Omitted for "auto": the runner would turn it into "no override" anyway,
    // and a field that never travels is one less thing to misread downstream.
    //
    // **A tier is folded here, not downstream** (2026-11-10). `runSession`
    // resolves a tier through the model's `effortMap` — level 3 of the
    // three-level fallback — because it has no way to know the gateway's
    // capability table. Only the host has that. Sending the tier name would
    // silently ignore the catalog and send `high` for `extra` on a model the
    // gateway says accepts `xhigh`.
    ...reasoningEffortOption(),
  };
}

/**
 * Read both config files and describe them for the renderer.
 *
 * A broken file is reported in `errors` rather than thrown: the settings page
 * must still open so the user can see (and fix) the other half. The kernel
 * itself refuses to start a run under a broken permissions file, so this is a
 * display concern only.
 */
function readConfigSnapshot() {
  try {
    return { config: kernel.readAppConfig(harnessHome), error: undefined };
  } catch (error) {
    return {
      config: undefined,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function configEvent() {
  const { config, error } = readConfigSnapshot();
  const base = {
    type: "settings",
    settings: {
      locale,
      // The picker's list: one row per provider, with the URL it points at.
      providers: Object.keys(providers).map((name) => ({
        id: name,
        baseUrl: providers[name]?.baseUrl ?? "",
      })),
      // The raw file, editable on the settings page. Named `providerConfig`
      // because `providers` above is already the picker's flat list: the two
      // shapes are different and one must not overwrite the other.
      providerConfig: config?.providers ?? providers,
      providersError: config?.providersError ?? (providersError === "" ? undefined : providersError),
      models: modelList,
      model: modelRef,
    },
  };
  if (config === undefined) {
    send({
      ...base,
      settingsError: error,
      settings: { ...base.settings, configPaths: { providers: providersPath } },
    });
    return;
  }
  send({
    ...base,
    settings: {
      ...base.settings,
      mcpServers: config.mcpServers,
      permissions: config.permissions,
      run: config.run,
      configPaths: {
        mcp: config.mcpPath,
        permissions: config.permissionsPath,
        run: config.runPath,
        providers: config.providersPath ?? providersPath,
      },
    },
  });
}

/**
 * Occupancy, its per-category split and spend, as of the last priced call.
 *
 * `state` is sent on boot and on every session switch; without these figures
 * the meter drops back to zero each time a conversation is reopened, even
 * though its transcript is full.
 *
 * The split is read from the same `usage` event that carried the occupancy —
 * the kernel writes both together, so taking them from different events could
 * pair a total with a breakdown of a different transcript. A log written before
 * the split existed simply has no such field, and the key stays absent rather
 * than travelling as `null` ("no measurement" is a different claim).
 */
function lastMeasure(events) {
  let context;
  let contextBreakdown;
  let costUsd;
  for (const event of events) {
    if (event?.type !== "usage" || typeof event.payload !== "object" || event.payload === null) continue;
    const payload = event.payload;
    if (typeof payload.context === "object" && payload.context !== null) {
      context = payload.context;
      contextBreakdown = payload.contextBreakdown;
    }
    if (typeof payload.costUsd === "number" && Number.isFinite(payload.costUsd)) {
      costUsd = payload.costUsd;
    }
  }
  return {
    ...(context === undefined ? {} : { context }),
    ...(contextBreakdown === undefined ? {} : { contextBreakdown }),
    ...(costUsd === undefined ? {} : { costUsd }),
  };
}

let lastSessionId = "";
let lastSessionMeasure = {};

function stateEvent() {
  // The cached measure belongs to the session that produced it; showing it
  // over a different conversation would be a fabricated number.
  const extra = sessionId !== "" && sessionId === lastSessionId ? lastSessionMeasure : {};
  const state = kernel.protocol.initialState({
    sessionId,
    cwd,
    locale,
    mode,
    model: modelRef,
    models: modelList,
    modelsSource: "providers.json",
    baseUrl: baseUrlOf(modelRef),
    ...extra,
  });
  // Both fields describe the selected model, so they are rebuilt from the
  // config on every event: a model switch changes what the menu may offer, and
  // a cached list would keep offering levels the new model drops.
  //
  // Assigned here rather than passed as options because the shared protocol
  // module still emits its own `auto` for them; until that module grows the
  // same option handling, overwriting is what keeps this event honest instead
  // of announcing `auto` right after the operator picked `high`.
  state.effort = currentEffort();
  state.effortChoices = effortChoices();
  return state;
}

/**
 * Build the runner for the current mode.
 *
 * The preset is fixed when the runner is constructed: the kernel reads
 * `permissions.preset` on every run it starts. Changing the mode therefore
 * rebuilds the runner, and that is only allowed while no turn is in flight so
 * no live run changes policy under the operator.
 */
function createRunner() {
  return kernel.createSessionRunner({
    harnessHome,
    ...(modelRef === "" ? {} : { model: modelRef }),
    // Omitted when no workspace is open. The runner's `resolveRunCwd` rejects
    // an empty string outright ("cwd 不能为空"), and passing the host's own
    // directory would put every new session in the install folder — the
    // phantom workspace again, this time recorded in `header.json`.
    ...(cwd === "" ? {} : { cwd }),
    permissions: { preset: mode },
    // OPT-15 / D-134: the kernel is in this same process, so every event it
    // commits is handed to us as soon as it is on disk — instead of waiting
    // up to one 200 ms poll of the log. This is an accelerator, not a second
    // protocol: `handleLiveEvent` translates through the same protocol context
    // the file pump uses, and that context's `lastSeq` cursor is what keeps an
    // event from being drawn twice. File following stays (crash recovery,
    // out-of-process writers, replay after reconnect), and a kernel that does
    // not know this option simply never calls it.
    onSessionEvent: (session, event) => {
      handleLiveEvent(session, event);
    },
  });
}

/**
 * Make one folder browsable by the file tree.
 *
 * Registration widens the read boundary, so a failure has to be reportable;
 * the boot call site ignores the outcome because the tree request itself
 * will carry the reason, and there is no click to answer at launch.
 */
async function registerRoot(target) {
  const register = kernel.filesApi?.registerWorkspaceRoot;
  if (typeof register !== "function") {
    throw new Error("内核未导出 registerWorkspaceRoot，请重新执行 npm run build");
  }
  return register(target);
}

/**
 * The boot workspace's registration, until the first command that needs it.
 *
 * `init` cannot await without delaying `ready`; a `getTree` that arrives
 * before the registration lands would be refused for the folder the window
 * opened in. Awaiting the same promise here closes that gap without making the
 * handshake wait on the filesystem.
 */
let pendingRoot = Promise.resolve(false);

/**
 * The first-run seed, started once by `init`.
 *
 * `undefined` until `init` runs. Kept as a promise (rather than fired and
 * forgotten) so a second `init` — the renderer reloading does not send one, but
 * a re-handshake would — cannot start a second copy, and so `getKb` can await
 * it before reporting a root that is about to change.
 */
let seedFirstRunPromise;

async function settleRoot() {
  try {
    await pendingRoot;
  } catch {
    // A failed registration is reported by the listing itself.
  }
}

/**
 * Derived titles, keyed by `id@createdAt`.
 *
 * The kernel header has no title field, so the first user message stands in
 * for one. Reading a log per row on every list would stall the sidebar on a
 * large home; the cache makes each session pay that cost once.
 *
 * **Only a hit is cached.** A miss means the log has no user event *yet*:
 * `runner.start()` returns as soon as `onSession` fires — the header is
 * written, the user event is not — so the `sessions` push that follows every
 * prompt runs before there is anything to read. Caching that empty answer
 * froze the row on its UUID for the life of the process: the title arrived
 * milliseconds later and nothing ever asked again. A session with genuinely
 * no messages now pays one log read per list push, which is the correct price
 * for a row that can still change.
 */
const titleCache = new Map();
const TITLE_SCAN_LIMIT = 30;

/** Cache key for one session row: a rename or a fork changes `createdAt`. */
function titleKey(entry) {
  return `${entry.id}@${entry.createdAt}`;
}

function titleFor(entry) {
  // A name the operator gave is the title; the first user message is only a
  // stand-in for a session nobody renamed.
  if (typeof entry.title === "string" && entry.title !== "") return entry.title;
  const key = titleKey(entry);
  const cached = titleCache.get(key);
  if (cached !== undefined) return cached;
  const title = sessions.titleOf(entry.id);
  // `titleOf` falls back to the id when the log has no user event; that is a
  // miss, not a title, and must not be remembered.
  if (title === entry.id || title === "") return "";
  titleCache.set(key, title);
  return title;
}

/** Rows per page when the renderer does not ask for a specific page size. */
const DEFAULT_SESSION_LIMIT = 80;

/**
 * The filter the renderer last asked for.
 *
 * Every command that changes a session pushes a fresh list (`sessionFlags`,
 * `deleteSession`, `forkSession`, the end of a turn). Those pushes reuse this
 * filter: otherwise archiving a row would answer with a list that still
 * contains it, and the archive button would look like it did nothing.
 */
let sessionListQuery = { includeArchived: false, limit: DEFAULT_SESSION_LIMIT };

/**
 * One spelling per workspace, for comparison only.
 *
 * Windows paths are case-insensitive and get written with either separator,
 * so `G:\proj` and `g:/proj/` name the same folder and must filter as one.
 */
function normalizeWorkdir(value) {
  return String(value ?? "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** Apply the renderer's filter to the full list, before paging. */
function filterSessions(all, query) {
  let rows = all;
  if (query.includeArchived !== true) {
    rows = rows.filter((entry) => entry.archived !== true);
  }
  if (typeof query.cwd === "string" && query.cwd !== "") {
    const wanted = normalizeWorkdir(query.cwd);
    rows = rows.filter((entry) => normalizeWorkdir(entry.workdir) === wanted);
  }
  if (query.status === "working") {
    rows = rows.filter((entry) => entry.id === sessionId && running);
  }
  return rows;
}

function sessionsEvent(query = sessionListQuery) {
  const all = sessions.list();
  // `sessions.list()` is already newest-first (`updatedAt ?? createdAt`), so
  // paging is stable: the same limit returns the same rows while nothing new
  // arrives.
  const filtered = filterSessions(all, query);
  const total = filtered.length;
  const limit =
    Number.isSafeInteger(query.limit) && query.limit > 0 ? query.limit : DEFAULT_SESSION_LIMIT;
  const page = filtered.slice(0, limit);
  let scanned = 0;
  const list = page.map((entry) => {
    const alreadyCached = titleCache.has(titleKey(entry));
    // A row with no derived title yet reports `""` rather than its id: the
    // renderer draws "no messages" for that, where an id reads as a name the
    // operator gave. It stays out of the cache so the next push can find it.
    const title = alreadyCached || scanned < TITLE_SCAN_LIMIT ? titleFor(entry) : "";
    if (!alreadyCached) scanned += 1;
    return { ...entry, title };
  });
  const event = kernel.protocol.sessionsEvent(list);
  event.sessions = event.sessions.map((session) => ({
    ...session,
    status: session.id === sessionId && running ? "working" : "ready",
  }));
  // The protocol counts the rows it was handed; the sidebar needs the size of
  // the whole filtered set to know whether "load more" still applies.
  event.total = total;
  event.all = total;
  event.limit = limit;
  return event;
}

// ---------------------------------------------------------------------------
// Read-only file access
// ---------------------------------------------------------------------------

/** Files larger than this are cut, never loaded whole. */
const MAX_PREVIEW_BYTES = 256 * 1024;
/** How much of a file is inspected for a NUL byte before calling it binary. */
const BINARY_SNIFF_BYTES = 8 * 1024;

/** Case-fold a resolved path for comparison; Windows does not distinguish. */
function pathKey(value) {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** True when `target` is `root` or lives underneath it. */
function isInside(root, target) {
  const parent = pathKey(root);
  const child = pathKey(target);
  if (child === parent) return true;
  return child.startsWith(parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`);
}

/**
 * The roots a preview may read from.
 *
 * The workspace and the open session's own directory: a session's artifacts
 * and log live beside it, and the operator pointing a preview at their own
 * project is the whole purpose. Anything else is refused rather than read and
 * hidden afterwards.
 */
function allowedReadRoots() {
  const roots = [cwd];
  if (sessionId !== "") roots.push(path.join(sessionsRoot, sessionId));
  return roots;
}

/**
 * Where a requested path would land, with symlinks resolved.
 *
 * The target may not exist (that is a different notice), so the deepest
 * existing ancestor is resolved instead and the rest is re-appended. Without
 * this, a symlinked parent directory would let a path pass the prefix check
 * while the actual file sat outside every allowed root.
 */
function resolveForCheck(target) {
  const absolute = path.resolve(target);
  const rest = [];
  let current = absolute;
  for (;;) {
    if (existsSync(current)) {
      const base = realpathSync(current);
      return rest.length === 0 ? base : path.join(base, ...rest.reverse());
    }
    const parent = path.dirname(current);
    if (parent === current) return absolute;
    rest.push(path.basename(current));
    current = parent;
  }
}

/** True when the path, once resolved, is inside one of the allowed roots. */
function isAllowedPath(target) {
  const resolved = resolveForCheck(target);
  return allowedReadRoots().some((root) => isInside(root, resolved));
}

/**
 * Read at most `maxBytes` of a regular file, and say whether it was cut.
 *
 * The descriptor is opened read-only and closed in `finally` so a refused or
 * oversized file leaves nothing behind. `readSync` is bounded by the file's
 * own size, which `lstat` already reported.
 */
function readBounded(absolute, maxBytes) {
  const fd = openSync(absolute, "r");
  try {
    const buffer = Buffer.allocUnsafe(maxBytes);
    const read = readSync(fd, buffer, 0, maxBytes, 0);
    return buffer.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

/** A NUL byte in the first 8 KiB means "not text"; the rest is not read. */
function looksBinary(buffer) {
  const sniff = buffer.subarray(0, BINARY_SNIFF_BYTES);
  return sniff.includes(0);
}

/**
 * Answer a file-preview request.
 *
 * Every failure path is a notice: a pane that shows nothing looks exactly like
 * an empty file, so a refused or unreadable path has to say why (R3).
 */
function readPreview(absolute, requested) {
  let stat;
  try {
    // `lstat`, then `realpath`: a symlink is not the file the operator thinks
    // they are reading, and its target may sit outside the allowed roots.
    stat = lstatSync(absolute);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : "";
    const reason = code === "ENOENT" ? "文件不存在" : `无法读取：${messageOf(error)}`;
    send({ type: "notice", level: "warn", text: `${reason}：${requested}` });
    return;
  }
  if (stat.isSymbolicLink()) {
    send({ type: "notice", level: "warn", text: `不读取符号链接：${requested}` });
    return;
  }
  if (!stat.isFile()) {
    send({ type: "notice", level: "warn", text: `不是普通文件：${requested}` });
    return;
  }
  let buffer;
  try {
    buffer = readBounded(absolute, Math.min(stat.size, MAX_PREVIEW_BYTES));
  } catch (error) {
    send({ type: "notice", level: "warn", text: `读取失败：${messageOf(error)}` });
    return;
  }
  const truncated = stat.size > MAX_PREVIEW_BYTES;
  const binary = looksBinary(buffer);
  const content = binary ? "" : buffer.toString("utf8");
  send({ type: "file", file: { path: requested, content, truncated, binary } });
}

// ---------------------------------------------------------------------------
// Event pump
// ---------------------------------------------------------------------------

function stopFollow() {
  if (followAbort !== undefined) {
    followAbort.abort();
    followAbort = undefined;
  }
  followTask = undefined;
}

// ---------------------------------------------------------------------------
// Completion results (background jobs + subagents)
// ---------------------------------------------------------------------------

/** How often a finished job is turned into a log event. */
const BACKGROUND_PUMP_MS = 1_000;

/**
 * Two properties this pump must have, both learned the hard way.
 *
 * **It must not take a second handle while a run holds one.** The session lock
 * is re-entrant *within one process* (`src/session/lock.ts`: a second
 * `resumeSession` for a directory this process already holds succeeds instead
 * of answering `session_locked`). So "if the lock is busy the entry is
 * dropped" was never true mid-turn — the pump got its own handle, with its own
 * copy of the event list, and the two writers computed seq numbers from
 * separate arrays. Measured: `run -> seq 1` and `pump -> seq 1`, after which
 * `readSessionDir` throws `invalid_seq` and the log can never be read again.
 * The pump's `close()` also wrote `header.status = "closed"` while the turn was
 * still running, which ends `startFollow` early — the live transcript would
 * have stopped mid-answer.
 *
 * **The two queues drain through one writer.** Background results and subagent
 * results used to be two functions started side by side on the same tick, each
 * opening its own handle. Same defect, one level down: whichever pair of
 * completions landed together collided. One function, one handle, no ordering
 * question.
 *
 * Both are cheap to satisfy: a completion has no deadline, so a tick that
 * cannot write simply leaves its entries queued and the next tick (after the
 * turn ends) writes them. Nothing is dropped for being early.
 */
let completionPumpInFlight = false;

/**
 * Write every finished background job / subagent as an event, in one batch.
 *
 * The log is the single source of truth in this app: a reopened session has to
 * show what that ten-minute build ended up doing, and an out-of-band message
 * would be gone the moment the window closed. So a completion goes through
 * `take*Completions` → an appended event → the normal event pump, which is
 * already watching the log.
 *
 * Returns without taking anything when a run (or a `/compact`) is in flight:
 * the entries stay in their queues for the next tick. That is deliberate —
 * taking them here and failing to write would lose a result this app promised
 * to keep, and the mid-turn handle is exactly what corrupted the log.
 *
 * Once a handle *is* available, the three failure paths are the three facts:
 *
 *   - no session / no kernel queue → nothing to do, silently;
 *   - the handle cannot be opened → the result could NOT be written, and
 *     saying only "finished" would be a lie about a line nobody can read back
 *     (R3). The entry is dropped at this point (the job's own `check` command
 *     still reports it) rather than retried forever;
 *   - the append throws → the same, with the kernel's own reason.
 *
 * The subagent payload is the kernel's `SubagentSummary` itself — no
 * reassembly here, so there is no second place where those fields could drift.
 */
async function pumpCompletions() {
  if (sessionId === "") return;
  // A live run owns the handle for the whole turn. See the note above: taking
  // a second one does not fail, it corrupts the log.
  if (running) return;
  if (completionPumpInFlight) return;
  const background = kernel.background;
  const subagent = kernel.subagent;
  const canDrainBackground =
    background !== undefined && typeof background.takeBackgroundCompletions === "function";
  const canDrainSubagent =
    subagent !== undefined && typeof subagent.takeSubagentCompletions === "function";
  if (!canDrainBackground && !canDrainSubagent) return;

  completionPumpInFlight = true;
  try {
    const id = sessionId;
    let handle;
    try {
      handle = await kernel.resumeSession(path.join(sessionsRoot, id));
    } catch (error) {
      // Not the mid-turn case (that returned above): this is a lock held by
      // another process, or an unreadable directory. Say so instead of
      // swallowing it (R3).
      const backgroundPending = canDrainBackground
        ? background.takeBackgroundCompletions(id)
        : [];
      const subagentPending = canDrainSubagent ? subagent.takeSubagentCompletions(id) : [];
      if (backgroundPending.length === 0 && subagentPending.length === 0) return;
      send({
        type: "notice",
        level: "dim",
        text:
          `后台作业或子代理已结束，但会话被占用，结果未能写入日志：${messageOf(error)}`,
      });
      return;
    }
    try {
      // Take inside the handle's lifetime so a failure here cannot drop an
      // entry we never had a chance to write. Both queues drain through the
      // same handle: one writer, one seq sequence.
      if (canDrainBackground) {
        for (const payload of background.takeBackgroundCompletions(id)) {
          // Draw it too, not just write it. A completion by definition lands
          // after the turn that started it, and by then neither delivery path
          // is running: `follow` returned when the header went `closed`
          // (`log-tail.ts`), and the accelerator only accepts events while
          // `ctx.running` and only a contiguous seq. Appending without
          // delivering left the transcript showing "running" forever, and the
          // next prompt's `since = headSeq` skipped the line entirely.
          const written = await handle.append({ type: "background_result", payload });
          deliverPumpedEvent(written);
        }
      }
      if (canDrainSubagent) {
        for (const payload of subagent.takeSubagentCompletions(id)) {
          const written = await handle.append({ type: "subagent_result", payload });
          deliverPumpedEvent(written);
        }
      }
    } catch (error) {
      send({
        type: "notice",
        level: "warn",
        text: `作业结果写入失败：${messageOf(error)}`,
      });
    } finally {
      void handle.close().catch(() => undefined);
    }
  } finally {
    completionPumpInFlight = false;
  }
}

/**
 * Draw one event that the pump just appended itself.
 *
 * The two normal delivery paths are both unavailable here, so this is
 * deliberately a *third* one, and it is only safe because of where it sits:
 *
 * - `follow` is gone. The kernel's follower returns as soon as the header says
 *   `closed`, and every `handle.close()` writes that (`session/handle.ts`). A
 *   completion is by definition written after its turn ended, so by then there
 *   is no follower to see it.
 * - The in-process accelerator is gone too: `handleLiveEvent` drops anything
 *   that arrives while `!ctx.running`, and it only translates a *contiguous*
 *   `lastSeq + 1`. A pump-opened handle is a different object anyway — it is
 *   not wired to `onSessionEvent` at all.
 *
 * So the pump is the only place that knows this event exists. It has just
 * written it, it has the whole event (seq included), and it is the only writer
 * that can produce it — which is what keeps this from double-drawing: nothing
 * else is watching this log at this moment.
 *
 * The cursor is advanced so the *next* prompt does not replay it. It is set
 * past the event rather than incremented, because the pump's seq is the log's
 * real seq and the host may have missed earlier ones: jumping to what was just
 * written makes "everything up to here is on screen" true, which is exactly
 * what `ctx.lastSeq` means everywhere else in this file.
 */
function deliverPumpedEvent(event) {
  try {
    // `sessionEventToHostEvents` skips anything `<= ctx.lastSeq`; move past it
    // first so this event is translated.
    if (Number.isSafeInteger(event.seq) && event.seq > ctx.lastSeq) {
      ctx.lastSeq = event.seq - 1;
    }
    deliverKernelEvent(event);
  } catch (error) {
    // Same trade as the accelerator: a duplicated frame is recoverable by the
    // reader, a silently dropped one is not. Rewind so a later replay shows it.
    ctx.lastSeq = Math.min(ctx.lastSeq, Number.isSafeInteger(event.seq) ? event.seq - 1 : ctx.lastSeq);
    send({
      type: "notice",
      level: "warn",
      text: `事件已写入日志但未能显示：${messageOf(error)}`,
    });
  }
}

/** Start the drain loop. Idempotent: a second call does not stack timers. */
function startBackgroundPump() {
  if (backgroundPump !== undefined) return;
  backgroundPump = setInterval(() => {
    void pumpCompletions().catch(() => undefined);
  }, BACKGROUND_PUMP_MS);
  // Never a reason to keep the app alive on its own; a real run has its own
  // handles.
  backgroundPump.unref?.();
}

function stopBackgroundPump() {
  if (backgroundPump !== undefined) {
    clearInterval(backgroundPump);
    backgroundPump = undefined;
  }
}

/**
 * Deliver every event newer than `since` and then keep following.
 *
 * The kernel's `follow` returns when the session header flips to `closed`,
 * which happens at the end of every run — that return is this host's "turn
 * finished" signal when the log does not carry an explicit `status`.
 */
function startFollow(id, since) {
  stopFollow();
  followAbort = new AbortController();
  const signal = followAbort.signal;
  const task = (async () => {
    try {
      const reader = eventSource.follow(id, since, signal);
      for await (const event of reader) {
        if (signal.aborted) return;
        deliverKernelEvent(event);
      }
      if (signal.aborted) return;
      // Stream ended without an explicit run_end (a crash or an aborted run
      // whose status event never landed). Close the turn honestly.
      if (ctx.running) {
        ctx.running = false;
        running = false;
        send({ type: "run_end" });
      }
      send(sessionsEvent());
    } catch (error) {
      if (signal.aborted) return;
      send({
        type: "notice",
        level: "warn",
        text: `事件流中断：${error instanceof Error ? error.message : String(error)}`,
      });
      if (ctx.running) {
        ctx.running = false;
        running = false;
        send({ type: "run_end" });
      }
    }
  })();
  followTask = task;
}

/**
 * Translate one kernel event with the current protocol context and send it.
 *
 * Shared by the file pump and the in-process channel (`handleLiveEvent`) so
 * the transcript is drawn the same way whichever path got there first. The
 * dedupe is the context's own `lastSeq`: `sessionEventToHostEvents` drops any
 * event whose seq has already been translated, and this is the single cursor
 * both paths advance — there is no second ledger to disagree with it.
 */
function deliverKernelEvent(event) {
  // Keep the cached measure current: a later `state` (a settings change,
  // a session switch back) reads it rather than the log.
  if (event.type === "usage" && typeof event.payload === "object" && event.payload !== null) {
    if (typeof event.payload.context === "object" && event.payload.context !== null) {
      lastSessionMeasure = { ...lastSessionMeasure, context: event.payload.context };
    }
    if (typeof event.payload.costUsd === "number" && Number.isFinite(event.payload.costUsd)) {
      lastSessionMeasure = { ...lastSessionMeasure, costUsd: event.payload.costUsd };
    }
  }
  for (const message of kernel.protocol.sessionEventToHostEvents(event, ctx)) {
    send(message);
  }
}

/**
 * The in-process accelerator's half of the event pump (OPT-15 / D-134).
 *
 * The kernel hands us every event right after it is committed to the log, so
 * the transcript no longer waits out the 200 ms poll. This is *only* an
 * accelerator: the file pump stays, and it is still the one that recovers
 * after a crash, reads what another process wrote, and replays on reconnect.
 *
 * Two rules make the two paths coexist without drawing anything twice:
 *
 * 1. Only the current run is accepted. Events from a finished run (or from a
 *    session the operator has since switched away from) are the file pump's
 *    business; translating them here would talk over the transcript.
 * 2. Only a *contiguous* seq is translated (`lastSeq + 1`). A gap means the
 *    accelerator missed something the log has — the only such case today is
 *    crash-recovery events, which are appended before this run attaches — and
 *    the event is deliberately left to the pump, which replays the log in
 *    order from the same cursor. Skipping keeps the cursor honest: it never
 *    jumps over an event nobody has drawn.
 *
 * The reverse order needs no rule of its own: if the pump got there first,
 * `ctx.lastSeq` has already passed the seq and `sessionEventToHostEvents`
 * drops the live copy.
 */
function handleLiveEvent(session, event) {
  if (!ctx.running) return;
  // A brand-new run has no id until `start` returns; while the id is empty
  // there is nothing else in flight, so the event can only belong to it.
  if (sessionId !== "" && session !== sessionId) return;
  if (typeof event !== "object" || event === null) return;
  if (!Number.isSafeInteger(event.seq)) return;
  if (event.seq !== ctx.lastSeq + 1) return;
  const before = ctx.lastSeq;
  try {
    deliverKernelEvent(event);
  } catch (error) {
    // R3 / failure semantics: the accelerator reports its own failure and the
    // pump still carries every event from the log. Rewinding the cursor is
    // what lets the pump re-deliver this one instead of treating it as a
    // duplicate of something that never reached the screen.
    //
    // The translation may have already sent part of this event's messages
    // before it threw, so that one event can be drawn twice. That is the
    // deliberate trade: this path is an accelerator, and a duplicated frame is
    // recoverable by the reader while a silently dropped one is not.
    ctx.lastSeq = before;
    send({
      type: "notice",
      level: "warn",
      text: `实时事件通道出错，已回退到日志轮询：${messageOf(error)}`,
    });
  }
}

// ---------------------------------------------------------------------------
// Skills and the slash-command catalogue
// ---------------------------------------------------------------------------

/**
 * The built-in slash commands this form can actually run.
 *
 * All four have a real handler here: `/clear` maps to `newSession`,
 * `/context` is answered by the renderer from the kernel's own measurement,
 * `/compact` runs the kernel's compaction, and `/hook` reads the same config
 * the next run will load. A verb with no route behind it would be a menu row
 * that fails on click (R3), so the list is short on purpose.
 *
 * One function, called by both `init` and `listCommands`: the boot push and
 * the answer to the renderer's own request have to be the same list, and two
 * literals for one catalogue is exactly how they drift apart.
 */
function builtinCommands() {
  return [{ name: "clear" }, { name: "context" }, { name: "compact" }, { name: "hook" }];
}

/** What the settings page and the transcript show when the store is absent. */
const SKILLS_MISSING = "内核未导出技能存储，请重新执行 npm run build";

/**
 * What `/hook` says when this `dist/` has no hooks config reader.
 *
 * The kernel itself may well have the hooks feature and simply be compiled
 * before the reader was split into its own module; either way the honest
 * answer is "this build cannot show them", not an empty list (R3).
 */
const HOOKS_MISSING = "钩子配置读取不可用：内核未编译到这一版，请先 npm run build";

/**
 * A settings-page refusal, tagged so the renderer can route it to that page.
 *
 * The save handlers below are called while the settings dialog is open, and
 * the dialog is a `showModal()` on top of the transcript: a bare `notice`
 * drawn behind it is a failure the user never sees — the click looks like it
 * did nothing at all (R3). `page` names the settings page that owns the form,
 * so the renderer can put the sentence beside the field that was saved and
 * leave every other notice in the transcript.
 */
function settingsNotice(page, text) {
  send({ type: "notice", level: "warn", text, domain: "settings", page });
}

/**
 * A skill failure, tagged so the renderer can route it to the settings page.
 *
 * Every one of these is answered while the settings dialog is open, and the
 * dialog is a `showModal()` on top of the transcript: a bare `notice` drawn
 * behind it is a failure the user never sees (R3). `domain` is the routing
 * key — the renderer keeps a plain `notice` in the transcript, and puts a
 * `skills` one in the page that asked for it.
 */
function skillNotice(text) {
  send({ type: "notice", level: "warn", text, domain: "skills" });
}

/**
 * The compiled skill store, or `undefined` when this `dist/` has none.
 *
 * The import is namespaced and `catch`-ed (see the startup block): a kernel
 * built before `skills/store.js` landed boots normally, and every skill
 * command reports the gap instead. The check is on the namespace member, not
 * on the import: a module that exists but does not yet export `readSkills` is
 * the same unsupported state, and only the namespace can see that.
 */
function skillStore() {
  const store = kernel.skills;
  if (store === null || typeof store !== "object") return undefined;
  return typeof store.readSkills === "function" ? store : undefined;
}

/**
 * Where the store should look, as `{ home, workdir, agentsHome }`.
 *
 * An empty `cwd` is "no workspace open" and is omitted rather than sent as
 * `""`: a defined workdir means "also read project skills underneath it", and
 * the empty string would resolve against the host process's own directory —
 * making an unrelated folder's `.embedded/skills` count as this workspace's.
 *
 * `agentsHome` is skill-CLI's root (`~/.agents` by default). It is passed
 * explicitly rather than left to the store's default so that `AGENTS_HOME`
 * reaches it — the same override `HARNESS_HOME` has — and so the value the app
 * reads is the one this host resolved, not a second lookup inside the kernel.
 */
function skillsLocation() {
  const agentsHome = process.env.AGENTS_HOME?.trim();
  return {
    home: harnessHome,
    ...(cwd === "" ? {} : { workdir: cwd }),
    ...(agentsHome === undefined || agentsHome === "" ? {} : { agentsHome }),
  };
}

/** One skill exactly as the renderer consumes it — no extra fields. */
function skillRow(skill) {
  return {
    name: String(skill?.name ?? ""),
    description: typeof skill?.description === "string" ? skill.description : "",
    argumentHint: typeof skill?.argumentHint === "string" ? skill.argumentHint : "",
    // The renderer draws `project` vs `user` and nothing else; a store that
    // ever grows a third scope must be taught here before it can be drawn.
    scope: skill?.scope === "project" ? "project" : "user",
    body: typeof skill?.body === "string" ? skill.body : "",
  };
}

/**
 * Read the whole skill library, or `undefined` when the kernel has no store.
 *
 * `problems` is kept apart from `skills` on purpose: a file whose front matter
 * does not close is a file the operator can fix, and dropping it silently
 * would make the library read as "nothing here" (R3). A store that throws is
 * turned into a problem with the reason instead of taking the command down —
 * the settings page still has to open so the file can be repaired by hand.
 *
 * Every caller re-reads from disk. There is no cache to invalidate: the files
 * are hand-editable, and a cached list would describe a folder nobody
 * re-listed.
 */
function readSkillsSnapshot() {
  const store = skillStore();
  if (store === undefined) return undefined;
  let result;
  try {
    result = store.readSkills(skillsLocation());
  } catch (error) {
    return { skills: [], problems: [{ file: "", message: messageOf(error) }] };
  }
  return {
    skills: (Array.isArray(result?.skills) ? result.skills : []).map(skillRow),
    problems: (Array.isArray(result?.problems) ? result.problems : []).map((problem) => ({
      file: String(problem?.file ?? ""),
      message: String(problem?.message ?? ""),
    })),
  };
}

/**
 * Everything the `/` menu may offer: the builtins, then one row per skill.
 *
 * Built-in entries stay `{ name }` — the renderer supplies their localized
 * description from its own catalogue and treats a missing `source` as
 * `"builtin"`. Skill rows carry what the file says, tagged `source: "skill"`,
 * which is what makes the palette insert `/name ` for arguments instead of
 * running it as a builtin verb.
 *
 * A skill that shadows a builtin is still listed: the renderer merges rows by
 * name and the first one (the builtin) wins, so the file is unreachable from
 * `/` without this list having to hide it — and hiding it here would not stop
 * the settings page from showing it, because that page reads `skills`.
 */
function commandCatalogue(snapshot = readSkillsSnapshot()) {
  const commands = builtinCommands();
  if (snapshot === undefined) return commands;
  for (const skill of snapshot.skills) {
    if (skill.name === "") continue;
    commands.push({
      name: skill.name,
      description: skill.description,
      argumentHint: skill.argumentHint,
      source: "skill",
    });
  }
  return commands;
}

/**
 * Push the fresh library and the refreshed palette, in that order.
 *
 * Both, always: the settings page draws from `skills` and the composer's `/`
 * menu from `commands`, and a save that refreshed only one would leave the two
 * views disagreeing about which skills exist.
 *
 * The runner is deliberately not rebuilt. Skills do not change the kernel's
 * tool set, and rebuilding would discard the session state that outlives one
 * conversation for a file that only affects the palette.
 */
function broadcastSkills() {
  const snapshot = readSkillsSnapshot();
  if (snapshot === undefined) {
    send({ type: "notice", level: "warn", text: SKILLS_MISSING });
    return;
  }
  send({ type: "skills", ...snapshot });
  send({ type: "commands", commands: commandCatalogue(snapshot) });
}

/**
 * Write the current effort table back to `run.json`, keeping the other limits.
 *
 * `saveRunLimits` replaces the whole file, so the table is sent together with
 * the limits already loaded — otherwise a click on the popover would erase the
 * operator's `maxTurns` / `systemPrompt`. The local copy is updated before the
 * write (the callers do that) and restored from disk only when the write
 * actually fails, because an optimistic local value that outlived a failed
 * write would be a level the next run uses but the file does not record.
 *
 * Failures are reported, not swallowed (R3): the caller already sent the
 * `state`, and the notice is what stops that from being the last word.
 */
let effortWrite = Promise.resolve(true);

/**
 * @returns whether the file now records the current table.
 */
function persistEffort() {
  const wanted = {
    maxTurns: runLimits.maxTurns,
    maxCostUsd: runLimits.maxCostUsd,
    timeoutMs: runLimits.timeoutMs,
    deadlineMs: runLimits.deadlineMs ?? null,
    systemPrompt: runLimits.systemPrompt,
    reasoningEffortByModel: { ...effortTable() },
  };
  // Serialized: two menu clicks in one tick must not race to rename two
  // different temp files over the same target, and the last click must win.
  effortWrite = effortWrite
    .then(() => kernel.writeRunLimits(harnessHome, wanted))
    .then(
      (written) => {
        runLimits = written;
        return true;
      },
      (error) => {
        // Reported, never swallowed (R3). The caller puts the in-memory value
        // back, so the next run cannot use a level the file does not record.
        send({
          type: "notice",
          level: "warn",
          text: `推理强度未保存：${messageOf(error)}`,
        });
        return false;
      },
    );
  return effortWrite;
}

/**
 * The kernel's sentence for "this log has no `system` event, so one cannot be
 * appended on resume" (BACKLOG 5.2 / D-221 ②).
 *
 * The kernel's own code (`system_prompt_mismatch`) does not reach this host:
 * a failure raised before the run is ready is re-thrown by the runner as
 * `model_unavailable`, with the original sentence carried inside the message.
 * So `error.code` here is always `model_unavailable`, and the sentence is the
 * only fact that separates this shape of the mismatch — the one with an exit
 * the operator can act on — from the other shape ("Session system prompt does
 * not match …"), where a prompt *is* recorded and this advice would be false.
 * The kernel rule itself is untouched; this is a presentation decision.
 */
const NO_SYSTEM_PROMPT_EVENT =
  "Cannot add a system prompt to a non-empty session without a system event";

function systemPromptMismatchHint(error) {
  if (!(error instanceof Error) || !error.message.includes(NO_SYSTEM_PROMPT_EVENT)) {
    return undefined;
  }
  // The settings input that used to produce this is gone, so the only path
  // left is a hand-edited `run.json`. Name the file this host actually reads —
  // "clear the setting" without a path sends the reader hunting.
  return `发送失败：这个会话没有记录系统提示词，续聊时不能补写。请新建会话，或清空 ${path.join(harnessHome, "run.json")} 里的 systemPrompt 后重试。`;
}

async function handlePrompt(text) {
  if (typeof text !== "string" || text.trim() === "") {
    send({ type: "error", message: "消息不能为空" });
    return;
  }
  // The transcript on screen is a subagent's finished log. Its job is over and
  // its directory is owned by nobody: a prompt accepted here would either be
  // written into a session with no runner or silently start a turn in the
  // parent while the screen shows the child — two timelines in one window.
  // The renderer disables its composer for the same reason; this is the second
  // entrance, for a window that has not been rebuilt.
  if (readonlySession !== null) {
    send({
      type: "notice",
      level: "warn",
      text: `正在查看子代理 ${readonlySession.childId} 的会话记录（只读），不能在这里发消息；先返回父会话`,
    });
    return;
  }
  if (ctx.running) {
    // The kernel refuses a second concurrent run (`session_busy`); say so
    // before posting instead of surfacing a 409 as a send failure.
    send({ type: "notice", level: "warn", text: "当前回合尚未结束，请先停止或等待" });
    return;
  }

  let since = -1;
  if (sessionId !== "") {
    try {
      const snapshot = await eventSource.read(sessionId, -1);
      since = snapshot.headSeq;
    } catch {
      since = -1;
    }
  }

  ctx = kernel.protocol.createContext({ sessionId, cwd });
  // Everything up to `since` is already on screen (or belongs to a previous
  // turn); the pump below starts at the same cursor. Seeding it is also what
  // lets `handleLiveEvent` recognise a contiguous seq on a resumed session.
  ctx.lastSeq = since;
  ctx.running = true;
  running = true;
  send({ type: "run_start" });

  let outcome;
  try {
    outcome = await runner.start({
      text,
      ...(sessionId === "" ? {} : { sessionId }),
      // A new session records this as its workdir. A resumed one keeps the
      // header's own, so the value is harmless there — the kernel ignores it
      // when `sessionId` is set. An empty cwd is omitted rather than sent as
      // "": the runner would resolve it against the host's own directory.
      ...(cwd === "" ? {} : { cwd }),
      ...runLimitOptions(),
    });
  } catch (error) {
    running = false;
    ctx.running = false;
    // Only the "no system event recorded" shape gets the readable exit; every
    // other start failure keeps today's sentence, kernel text included. The
    // check is on the message because the runner flattens the code (see
    // `systemPromptMismatchHint`); an unmapped code therefore cannot be
    // swallowed by an over-broad `code ===` branch here.
    send({
      type: "error",
      message: systemPromptMismatchHint(error)
        ?? `发送失败：${error instanceof Error ? error.message : String(error)}`,
    });
    send({ type: "run_end" });
    return;
  }

  const created = outcome.created;
  if (created || outcome.sessionId !== sessionId) {
    sessionId = outcome.sessionId;
    lastSessionId = sessionId;
    lastSessionMeasure = {};
    // No `session_loaded`: the renderer already echoed the user's message.
    // Only switching to another session rebuilds the transcript.
    send(stateEvent());
  }
  // The follow must start after `start` so a brand-new log exists; `since`
  // was captured before it, so the first events of this run are included.
  startFollow(sessionId, since);
  // A background job outlives this turn, so its result cannot ride `follow`.
  // The pump outlives it too — started here, stopped only when the host is.
  startBackgroundPump();
  send(sessionsEvent());
}

function handleAbort() {
  // A compaction is not a turn: it has no session in the runner's registry, so
  // `runner.abort` would answer "nothing is running" while a summary request
  // kept the UI busy. The controller is the stop button for it.
  if (compactAbort !== undefined) {
    compactAbort.abort();
    return;
  }
  if (sessionId === "" || !runner.abort(sessionId)) {
    send({ type: "notice", level: "dim", text: "没有正在运行的会话" });
    return;
  }
  // The kernel appends `interrupted` and closes the session; the pump will
  // deliver both and emit run_end. Nothing else to send here.
}

/**
 * Run the kernel's compaction on the open session, now.
 *
 * There is no shortcut here: the same `compactSession` the loop calls is
 * invoked against a handle opened for this command, keeps the same boundaries
 * and writes the same `compaction` events the transcript already knows how to
 * draw. The host's only jobs are the bookkeeping the loop would have done for
 * it — a busy state, an abort path, and a fresh measurement afterwards.
 *
 * One deliberate difference from the loop: this command compacts whether or
 * not the session has reached the soft threshold (`force: true`). The operator
 * pressed the button, so the occupancy check is not theirs to lose; the
 * threshold still travels to the kernel as `compactAt` for the report and the
 * meter, but it no longer decides whether anything happens.
 *
 * Every outcome is stated with real numbers: a completion quotes the occupancy
 * measured before and after, a no-op says so with the before figure, and a
 * failure carries the kernel's own reason. Nothing here reports success it did
 * not observe (R3), and nothing invents a zero for a figure it could not take.
 */
async function handleCompact() {
  if (sessionId === "") {
    send({ type: "notice", level: "warn", text: "没有打开的会话" });
    return;
  }
  if (ctx.running) {
    send({ type: "notice", level: "warn", text: "当前回合尚未结束，请先停止或等待" });
    return;
  }
  let header;
  try {
    ({ header } = await sessions.detailTolerant(sessionId));
  } catch (error) {
    send({ type: "notice", level: "warn", text: `上下文压缩失败：${messageOf(error)}` });
    return;
  }
  const model = header.model ?? modelRef;
  if (model === "") {
    send({ type: "notice", level: "warn", text: "没有可用的模型，无法压缩上下文" });
    return;
  }

  const modules = await compactModules();
  if (modules === undefined) {
    send({
      type: "notice",
      level: "warn",
      text: "上下文压缩不可用：内核未编译，请先 npm run build",
    });
    return;
  }

  let handle;
  const controller = new AbortController();
  compactAbort = controller;
  const signal = controller.signal;
  // The UI state is set only once the session is actually held: a refusal
  // before this point must not flash a busy meter.
  ctx.running = true;
  running = true;
  send({ type: "run_start" });
  try {
    const providers = modules.loadProviders(harnessHome);
    const { provider, modelName, model: modelCfg } = modules.resolveModelRef(providers, model);
    const apiKey = modules.resolveProviderApiKey(provider);
    // The summary is a real completion on the same model, so it carries the
    // same effort the operator selected: a compaction that quietly ran at a
    // different level than the conversation would be a second, invisible
    // setting. Keyed by the *session's* model (`model`), not `modelRef` —
    // `handleCompact` already resolves the header's model for the same reason.
    const storedEffort = runLimits.reasoningEffortByModel?.[model];
    // Same rule as `runSession` (`src/index.ts`): a tier is folded through this
    // model's `effortMap`, a protocol value goes as itself. Passing `galaxy`
    // straight to the adapter would throw here, and `/compact` is not the place
    // to discover that the composer's top tier is unrepresentable.
    // 三级回退同样适用于 /compact 的摘要调用：目录说这个模型接受什么，
    // 就用什么。`resolveTierAgainst` 不在旧内核里，那时退回 `resolveEffortTier`。
    const compactCapability = catalogFor(model);
    const summaryEffort = storedEffort === undefined
      ? undefined
      : modules.isEffortTier(storedEffort)
        ? (typeof kernel.resolveTierAgainst === "function"
          ? (kernel.resolveTierAgainst(modelCfg, storedEffort, compactCapability) ?? undefined)
          : modules.resolveEffortTier(modelCfg, storedEffort))
        : storedEffort;
    const modelProtocol = modules.createOpenAIProvider({
      baseUrl: provider.baseUrl,
      model: modelName,
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(summaryEffort === undefined ? {} : { reasoningEffort: summaryEffort }),
      ...(provider.requestTimeoutMs === undefined
        ? {}
        : { requestTimeoutMs: provider.requestTimeoutMs }),
      ...(provider.maxResponseBytes === undefined
        ? {}
        : { maxResponseBytes: provider.maxResponseBytes }),
    });

    const window = modules.resolveContextWindow(modelCfg);
    const softRatio = 0.8;
    const softLimit = Math.floor(window * softRatio);
    const tokensOf = (events) => modules.heuristicCountTokens(modules.buildMessages(events));

    // The handle is opened before anything is measured: it takes the session
    // lock, so "another process is using this conversation" is reported as
    // itself instead of as a measurement that could change a moment later.
    handle = await modules.resumeSession(path.join(sessionsRoot, sessionId));
    const lastSeq = handle.events().at(-1)?.seq ?? -1;
    // Measured whether or not it clears the threshold: the figure is what the
    // report compares against, and `force` below is what makes the threshold
    // stop being a gate.
    const beforeTokens = tokensOf(handle.events());

    try {
      await modules.compactSession({
        session: handle,
        model: modelProtocol,
        modelCfg,
        signal,
        softRatio,
        // The operator asked for a compaction, so the kernel's soft threshold
        // does not get to answer "nothing to do". `force` skips both the
        // early return and the microcompact stage; without it (a `dist/`
        // built before this option existed) the call behaves as it always
        // did, which the report below still describes honestly.
        force: true,
      });
    } finally {
      await handle.close().catch(() => undefined);
      handle = undefined;
    }

    // What this call appended is what happened. Reading the log again rather
    // than trusting a return value keeps the report tied to the record.
    const after = await sessions.detailTolerant(sessionId);
    const appended = after.events.filter((event) => event.seq > lastSeq);
    const compactions = appended.filter((event) => event.type === "compaction");
    const summary = compactions.filter((event) => event.payload?.kind === "summary");
    const failed = compactions.filter((event) => event.payload?.kind === "failed");
    const elided = compactions
      .filter((event) => event.payload?.kind === "microcompact")
      .reduce(
        (total, event) =>
          total + (Array.isArray(event.payload.elidedSeqs) ? event.payload.elidedSeqs.length : 0),
        0,
      );
    // The same measurement the kernel makes, taken again on the log as it now
    // stands. Both figures are facts about this command: `beforeTokens` from
    // the handle before it ran, `afterTokens` from the record after it. A
    // message build that throws is kept as its own outcome: a compaction that
    // did happen must not be reported as a failure because the meter choked
    // on the result, and no figure is invented to fill the gap (R3).
    let messagesAfter;
    let afterTokens = 0;
    let measureError;
    try {
      messagesAfter = modules.buildMessages(after.events);
      afterTokens = modules.heuristicCountTokens(messagesAfter);
    } catch (error) {
      measureError = error;
    }

    // `summary` and `microcompact` become the transcript's existing
    // `compacted` marker. `failed` is left to the branch below: the protocol
    // turns it into a warning too, and forwarding it here would print the same
    // kernel reason twice.
    for (const event of compactions) {
      if (event.payload?.kind === "failed") continue;
      for (const message of kernel.protocol.sessionEventToHostEvents(event, ctx)) {
        send(message);
      }
    }
    if (failed.length > 0) {
      // The kernel's own reason, stated once. It normally also wrote a
      // `compaction` event with `kind: "failed"`, which the protocol renders
      // as the same warning through the pump; this direct path exists because
      // nothing is following the log during the command.
      for (const event of failed) {
        for (const message of kernel.protocol.sessionEventToHostEvents(event, ctx)) {
          send(message);
        }
      }
    } else if (summary.length === 0 && elided === 0) {
      // compactSession ran but found nothing it could do. Saying so beats a
      // silent no-op the operator would read as "it worked". The figure is the
      // one measured before the call, stated so the operator can see what was
      // weighed.
      send({
        type: "notice",
        level: "dim",
        text: `压缩没有产生任何改动（上下文 ${beforeTokens} / 窗口 ${window} tokens，压缩阈值 ${softLimit}）`,
      });
    } else if (afterTokens > 0) {
      // What actually changed, in the two measurements that bracket it. No
      // fallback to 0: an unmeasurable `after` is not an empty transcript, and
      // the `compacted` marker above already reports that it happened.
      send({
        type: "notice",
        level: "dim",
        text: `压缩完成：上下文 ${beforeTokens} → ${afterTokens} tokens（窗口 ${window}，压缩阈值 ${softLimit}）`,
      });
    } else if (measureError !== undefined) {
      // The compaction was appended (the marker above says so); only the
      // "how much is left" figure is missing. Stated with the kernel's reason
      // instead of a made-up number.
      send({
        type: "notice",
        level: "warn",
        text: `压缩已完成，但未能重新测量上下文：${messageOf(measureError)}`,
      });
    }
    if (failed.length === 0 && summary.length === 0 && elided > 0) {
      // Only reachable through a kernel that still stops after microcompaction
      // (one built before `force`); it is a fact either way, so it is stated
      // whether or not the "压缩完成" line above had a measured `after`.
      send({
        type: "notice",
        level: "dim",
        text: `已省略 ${elided} 条工具结果（microcompact）`,
      });
    }

    // The meter must show the transcript as it now stands. The figure is the
    // kernel's own heuristic on the kernel's own message build — the same
    // measurement `compactSession` made — not a guess at how much a summary
    // saved. The split answers "what is the window spent on" for the same
    // message build; it is attached only when the compiled kernel exports it,
    // so a `dist/` that has compaction but not `context/breakdown.js` still
    // gets an honest total instead of a crash.
    if (afterTokens > 0 && window > 0) {
      // A split that throws costs the split, not the total: the kernel's own
      // loop takes the same stance (`query.ts` deletes the field and keeps the
      // measurement), and a compaction that did happen must not be reported as
      // a failure because its chart could not be drawn.
      let contextBreakdown;
      if (typeof modules.buildContextBreakdown === "function") {
        try {
          contextBreakdown = modules.buildContextBreakdown(messagesAfter, {
            window,
            used: afterTokens,
            compactAt: softLimit,
          });
        } catch {
          contextBreakdown = undefined;
        }
      }
      lastSessionMeasure = {
        ...lastSessionMeasure,
        context: {
          tokens: afterTokens,
          percent: Math.min(100, Math.round((afterTokens / window) * 1000) / 10),
          window,
        },
        ...(contextBreakdown === undefined ? {} : { contextBreakdown }),
      };
      send(stateEvent());
    }
  } catch (error) {
    if (signal.aborted) {
      send({ type: "notice", level: "dim", text: "上下文压缩已停止" });
      return;
    }
    send({ type: "notice", level: "warn", text: `上下文压缩失败：${messageOf(error)}` });
  } finally {
    if (handle !== undefined) await handle.close().catch(() => undefined);
    compactAbort = undefined;
    ctx.running = false;
    running = false;
    send({ type: "run_end" });
  }
}

/**
 * Release the MCP connections held for a conversation we are leaving.
 *
 * The kernel keeps one connection set per session, so switching away without
 * releasing would keep the probe/serial child processes alive for a
 * conversation nobody is looking at. Only called when no turn is in flight —
 * the running check is the caller's (a live run still needs its tools), and
 * this guard repeats it so a future call site cannot drop them mid-turn.
 *
 * A failure is reported, never silent (R3), and never blocks the switch: the
 * new session is already what the operator asked for, and the leftover process
 * will still be reaped when the runner is rebuilt or the host exits.
 */
function releaseSessionMcp(target) {
  if (target === "" || ctx.running || typeof runner?.closeSession !== "function") return;
  runner.closeSession(target).catch((error) => {
    send({
      type: "notice",
      level: "warn",
      text: `释放会话 MCP 连接失败：${messageOf(error)}`,
    });
  });
}

function handleNewSession() {
  if (ctx.running) {
    send({ type: "notice", level: "warn", text: "当前回合尚未结束，请先停止或等待" });
    return;
  }
  releaseSessionMcp(sessionId);
  stopFollow();
  sessionId = "";
  lastSessionId = "";
  lastSessionMeasure = {};
  // A new conversation is not the child's log any more (see `handleLoadSession`).
  readonlySession = null;
  ctx = kernel.protocol.createContext({ cwd });
  // `cwd` here is the folder the topbar currently names — including one adopted
  // from a conversation that was just opened. A new session starting where the
  // topbar points is the intended meaning of that switch.
  //
  // The effort is the host's current choice for the selected model, not a
  // literal `auto`: a new conversation runs under the same model, so the
  // popover must keep showing what the next request will actually send.
  send({ type: "session_loaded", messages: [], cwd, mode, effort: currentEffort() });
  send(stateEvent());
  send(sessionsEvent());
}

/**
 * Adopt the working directory a saved conversation was recorded in.
 *
 * Opening a conversation from the sidebar is a workspace switch: the topbar,
 * the file tree and the preview boundary all describe the project the
 * operator is now looking at, so all three have to follow the header rather
 * than the folder this window happened to boot in — switching conversations
 * therefore re-points the topbar's directory at the header's workdir.
 *
 * A workdir that is gone is not adopted — pointing the host at a directory
 * that does not exist would make every later tree request, every new session
 * and the topbar itself lie. The caller still opens the transcript; this
 * function only says what it did, and `stateEvent()` then keeps the old cwd.
 *
 * Returns the cwd the caller should build its protocol context with.
 */
function adoptSessionWorkdir(workdir) {
  if (typeof workdir !== "string" || workdir.trim() === "") return cwd;
  const resolved = path.resolve(workdir);
  // One `stat` rather than `exists` then `stat`: between the two the folder
  // could vanish, and a `stat` failure already says everything needed. It
  // follows symlinks on purpose — `registerWorkspaceRoot` does too, so a
  // project reached through a link is a real directory here as well.
  let isDirectory = false;
  let reason = "";
  try {
    isDirectory = statSync(resolved).isDirectory();
    if (!isDirectory) reason = "不是目录";
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : "";
    // "Gone" and "present but unreadable" are different facts, and the second
    // one must not be reported as the first.
    reason = code === "ENOENT" || code === "ENOTDIR"
      ? "已不存在"
      : `无法访问（${code === "" ? messageOf(error) : code}）`;
  }
  if (!isDirectory) {
    // R3: a record pointing at a folder that is gone or unreadable is said out
    // loud instead of being silently swapped for the boot folder.
    send({
      type: "notice",
      level: "warn",
      text: `会话记录的工作目录${reason}：${resolved}`,
    });
    return cwd;
  }
  cwd = resolved;
  // Same registration as `init`/`setCwd`: the folder has to be browsable by
  // the tree, not merely be where the next session runs. Not awaited — the
  // transcript replay must not wait on the filesystem — but parked so the
  // `getTree` that follows the topbar repaint settles it first.
  pendingRoot = registerRoot(cwd).catch(() => false);
  return cwd;
}

/**
 * The `atSeq` a command asked for, or `undefined` when it asked for none.
 *
 * One rule for both callers (`forkSession` / `loadSession`): an absent field
 * means "the end of the log", and a present one must be a non-negative
 * integer. It returns `null` for a value that is present and unusable — the
 * caller sends its own sentence, because "会话未分叉" and "会话未打开" are
 * different answers to the same bad number.
 *
 * The **upper bound is deliberately not checked here**. The log's last seq is
 * a fact each operation already owns: `fork` reads it in the kernel and rejects
 * an out-of-range position with its own message ("atSeq 必须是 0..N 之间的
 * 整数"), and `sessionLoadedEvent` projects the log and does the same. Checking
 * it again here would be a second read that could disagree with the one that
 * actually truncates.
 */
function requestedAtSeq(payload) {
  if (payload.atSeq === undefined) return undefined;
  if (typeof payload.atSeq !== "number" || !Number.isInteger(payload.atSeq) || payload.atSeq < 0) {
    return null;
  }
  return payload.atSeq;
}

async function handleLoadSession(id, atSeq) {
  if (ctx.running) {
    send({ type: "notice", level: "warn", text: "当前回合尚未结束，请先停止或等待" });
    return;
  }
  if (typeof id !== "string" || !kernel.isValidSessionId(id)) {
    send({ type: "error", message: `非法的会话 id: ${String(id)}` });
    return;
  }
  stopFollow();
  let detail;
  try {
    detail = await sessions.detailTolerant(id);
  } catch (error) {
    // Errors here are not a run failure, so they must not wear the `error`
    // banner (which sets the window's status to 错误): the launch opened no
    // session and the user did nothing wrong.
    //
    // Two facts must stay apart (D-214 / D-215). A session whose files are
    // gone is *not* a damaged header: the old code wrapped ENOENT into
    // `invalid_header`, so a deleted directory was reported as
    // "Invalid session header: <path>" and pointed the reader at a JSON file
    // that no longer existed. The kernel now raises `session_not_found` for
    // that case; `invalid_header` means the file is there and unreadable.
    const code = error instanceof Error && "code" in error ? error.code : "";
    if (code === "session_not_found") {
      // R3: "gone" is not "broken". Saying which one it is saves the reader
      // from opening a header file that does not exist any more.
      send({ type: "notice", level: "warn", text: `会话不存在：${id}（目录或 header.json 已被删除）` });
      return;
    }
    if (code === "invalid_header" || code === "invalid_event_line" || code === "invalid_seq" || code === "unknown_event_type") {
      // The file is there and the parser rejected it. Name the code so a
      // report of this notice can be matched to the kernel's own vocabulary.
      send({
        type: "notice",
        level: "warn",
        text: `会话文件损坏（${code}）：${messageOf(error)}。文件在磁盘上，但内容无法解析；请从侧栏另开会话。`,
      });
      return;
    }
    send({ type: "notice", level: "error", text: `会话读取失败：${messageOf(error)}` });
    return;
  }
  // Project before touching any host state. `sessionLoadedEvent` is the one
  // place that validates a replay position, and a position it rejects must
  // leave the operator looking at the conversation they already had — not at
  // a session that switched and then failed to draw.
  const lastSeq = detail.events.at(-1)?.seq ?? -1;
  let loaded;
  try {
    loaded = kernel.protocol.sessionLoadedEvent(detail.events, {
      // The record's own workdir, even when it no longer exists: the replay is
      // describing that conversation, and `adoptSessionWorkdir` runs after
      // this and says why the topbar is not moving there. When the record has
      // no workdir the host's own folder is the fallback `adoptSessionWorkdir`
      // would also have returned for an absent one.
      cwd: detail.header.workdir ?? cwd,
      mode,
      ...(atSeq === undefined ? {} : { atSeq }),
    });
  } catch (error) {
    // R3: an out-of-range position is said out loud, with the legal range the
    // projector named. A clamped replay would read as "replay to the end".
    send({ type: "notice", level: "warn", text: `会话未打开：${messageOf(error)}` });
    return;
  }
  // Switching conversations releases the MCP connections of the one being left
  // (same act as in `handleNewSession`). Reopening the current session is not
  // a switch and keeps them. Done here, after the read and the projection
  // succeeded: a failed load leaves the operator where they were, still
  // needing those tools.
  if (id !== sessionId) releaseSessionMcp(sessionId);
  sessionId = id;
  // Any parent session — the one the child belongs to or another — ends the
  // read-only view: the transcript is no longer the child's log, so a banner
  // over it would be describing a different screen. Cleared here because this
  // is the one place the sidebar, the banner's own "back" link and
  // `newSession` all converge on.
  readonlySession = null;
  running = false;
  // Follow the conversation's own project before the context and the `state`
  // are built: both carry a cwd, and they must describe the same folder as
  // the `session_loaded` below. Synchronous, so no other command can slip in
  // between the decision and the events that report it.
  const sessionCwd = adoptSessionWorkdir(detail.header.workdir);
  ctx = kernel.protocol.createContext({ sessionId: id, cwd: sessionCwd });
  ctx.lastSeq = lastSeq;
  lastSessionId = id;
  // The meter follows the same position as the transcript (BR-6 item 6): a
  // replay of event 3 must not show the spend and occupancy of event 40.
  lastSessionMeasure = lastMeasure(
    atSeq === undefined ? detail.events : detail.events.filter((event) => event.seq <= atSeq),
  );
  // The scrubber's maximum, always — a whole-log open still has to draw
  // "第 M / M 条". The projector emits `lastSeq` itself on a truncated
  // projection; this is the same fact for the untruncated one, taken from the
  // array the host already holds.
  loaded.lastSeq = lastSeq;
  // The shared protocol module emits a literal `auto` here. Overwritten with
  // the real choice so the transcript's header and the `state` that follows
  // do not disagree about what the next request will carry.
  loaded.effort = currentEffort();
  send(loaded);
  // The runner is deliberately not rebuilt here. Rebuilding would discard
  // state that outlives one conversation, and it is not needed for the cwd:
  // `handlePrompt` passes the current `cwd` in its start options for every
  // new session, which overrides the runner's constructor default. So the
  // folder adopted above is also where the next new conversation runs — the
  // topbar names that folder, and a new session using anything else would
  // make the two disagree. A resumed run passes no cwd at all (the kernel
  // reads the header), so this switch cannot alter an existing conversation's
  // workdir either.
  //
  // Waited for, unlike `init`: `setCwd` does the same, and by the time the
  // `state` naming this folder reaches the renderer the kernel already knows
  // the folder is browsable. A failed registration is not fatal — `getTree`
  // carries the reason.
  await settleRoot();
  send(stateEvent());
  // No follow: the session is closed, so following would end immediately.
  // The next prompt resumes it and starts a fresh pump.
}

/**
 * Open a finished subagent's own log, read-only.
 *
 * Deliberately the same shape as `handleLoadSession` — the same running guard,
 * the same two failure notices (gone vs. corrupt), the same projection entry
 * point, the same refusal to switch the transcript when the read or the
 * projection failed. The differences are exactly three, and all of them come
 * from the session being two directories deep and owned by nobody:
 *
 *   1. the directory comes from `subagentSessionDir`, which validates the two
 *      ids separately instead of concatenating a caller's string into a path;
 *   2. `sessionId` stays on the **parent**. The child has no runner, so an
 *      adopted id would make the next prompt write where nothing consumes it;
 *   3. `readonlySession` is set, which is what makes `prompt` refuse and what
 *      the renderer draws its permanent banner from.
 *
 * The workdir is not adopted: a child session records the parent's workdir, so
 * adopting it is a no-op in the common case and a workspace switch the
 * operator did not ask for in the rest.
 */
async function handleLoadSubagent(parentId, childId, atSeq) {
  if (ctx.running) {
    send({ type: "notice", level: "warn", text: "当前回合尚未结束，请先停止或等待" });
    return;
  }
  const dir = subagentSessionDir({
    sessionsRoot,
    parentId,
    childId,
    isValidSessionId: kernel.isValidSessionId,
  });
  if (dir === undefined) {
    send({ type: "error", message: `非法的子代理会话 id: ${String(parentId)} / ${String(childId)}` });
    return;
  }
  stopFollow();
  let detail;
  try {
    detail = await sessions.detailTolerantDir(dir);
  } catch (error) {
    // Same two-way split as `handleLoadSession`, and the same reason for it:
    // "gone" is not "corrupt", and a reader sent to inspect a header file that
    // no longer exists has been given the wrong next step (D-214 / D-215).
    const code = error instanceof Error && "code" in error ? error.code : "";
    if (code === "session_not_found") {
      send({
        type: "notice",
        level: "warn",
        text: `子代理会话不存在：${childId}（目录或 header.json 已被删除）`,
      });
      return;
    }
    if (code === "invalid_header" || code === "invalid_event_line" || code === "invalid_seq" || code === "unknown_event_type") {
      send({
        type: "notice",
        level: "warn",
        text: `子代理会话文件损坏（${code}）：${messageOf(error)}。文件在磁盘上，但内容无法解析。`,
      });
      return;
    }
    send({ type: "notice", level: "error", text: `子代理会话读取失败：${messageOf(error)}` });
    return;
  }
  let projection;
  try {
    projection = kernel.protocol.sessionLoadedEvent(detail.events, {
      // The child's own record of the workdir, exactly as a parent session
      // would report it — the transcript is a record of where it ran, and this
      // does not move the host's `cwd`.
      cwd: detail.header.workdir ?? cwd,
      mode,
      ...(atSeq === undefined ? {} : { atSeq }),
    });
  } catch (error) {
    send({ type: "notice", level: "warn", text: `子代理会话未打开：${messageOf(error)}` });
    return;
  }
  // The scrubbing position is deliberately **not** published. `sessionId`
  // stays on the parent, and the renderer's scrubber commits by sending
  // `loadSession{id: state.sessionId, atSeq}` — an `atSeq` measured against
  // the child's log would be handed to the parent's log, where the same number
  // means a different event. A hidden bar is the honest answer for a record
  // nobody can scrub; a bar that jumps the parent to the wrong place is not.
  //
  // Built by omission rather than by deleting two keys off the projection: the
  // two fields are the pair a truncated projection carries, and a reader of
  // this file should see that this answer has neither.
  const { lastSeq: _lastSeq, atSeq: _atSeq, ...loaded } = projection;
  // The transcript is about to be replaced, so the parent's live run has no
  // follower either way; `sessionId` itself does not move. Nothing here
  // touches `running`, because the guard above already established it is
  // false and the child has no turn to start or finish.
  sessionId = parentId;
  lastSessionId = parentId;
  // A fresh context with **no cursor**. `ctx.lastSeq` is the position in the
  // parent's log, and this read was the child's: copying the child's head here
  // would make the parent's next live events look already-delivered. Nothing
  // reads this cursor before `handlePrompt` replaces the whole context and
  // seeds `lastSeq` from the parent's own log — so the honest value is the
  // context's default.
  ctx = kernel.protocol.createContext({ sessionId: parentId, cwd });
  lastSessionMeasure = lastMeasure(
    atSeq === undefined ? detail.events : detail.events.filter((event) => event.seq <= atSeq),
  );
  loaded.effort = currentEffort();
  // The banner's data. The child id travels with the parent's so the renderer
  // can name it and so "back to the parent" is a `loadSession` it can already
  // send.
  loaded.readonly = { parentId, childId };
  readonlySession = { parentId, childId };
  send(loaded);
  send(stateEvent());
}

function handlePermission(id, answer) {
  if (sessionId === "") {
    send({ type: "notice", level: "warn", text: "没有可审批的会话" });
    return;
  }
  const decision = answer === "no" ? "deny" : "allow";
  void runner.decide(sessionId, String(id), decision).then((outcome) => {
    if (outcome.kind === "unknown_session" || outcome.kind === "unknown_request") {
      send({ type: "notice", level: "warn", text: "审批请求不存在或已失效" });
      send({ type: "permission_closed", id });
      return;
    }
    if (outcome.kind === "expired") {
      send({ type: "notice", level: "warn", text: "审批请求已过期" });
      send({ type: "permission_closed", id });
      return;
    }
    if (answer === "always") {
      send({
        type: "notice",
        level: "dim",
        text: "内核只按单次请求审批；“始终允许”本次生效，不会持久化",
      });
    }
  });
}

/**
 * Probe one model gateway and answer with a `provider_test` event.
 *
 * The probe itself is the kernel's: it resolves `apiKeyEnv` against this
 * process's environment, forwards a directly-typed `apiKey` into the outbound
 * request, and talks to the gateway. The host does not decide the outcome —
 * forwarding a `true` nobody measured would put a green card on an address
 * that was never contacted (R3).
 *
 * The key is write-only from here: it goes into `probeProvider` and nowhere
 * else. Every event text this function sends is passed through `redactKey`
 * first, because a thrown transport error is not ours to control and could
 * quote the request it failed on.
 *
 * Every path answers, so the settings page's card always leaves its "testing"
 * state; only a probe that is still in flight has no event yet.
 */
async function handleTestProvider(payload) {
  const baseUrl = typeof payload.baseUrl === "string" ? payload.baseUrl.trim() : "";
  const apiKey = typeof payload.apiKey === "string" ? payload.apiKey.trim() : "";
  // Not the key itself, just a way to keep it out of anything we print.
  const redactKey = (text) => (apiKey === "" ? text : text.split(apiKey).join("***"));
  if (baseUrl === "") {
    send({
      type: "provider_test",
      ok: false,
      baseUrl: "",
      error: "连接测试失败：请先填写模型服务地址（baseUrl）",
    });
    return;
  }
  const probe = probeModule?.probeProvider;
  if (typeof probe !== "function") {
    // A `dist/` built before the probe landed. Say what to do about it; the
    // rest of the host keeps working, which is why this is not fatal.
    send({
      type: "provider_test",
      ok: false,
      baseUrl,
      error: "连接测试不可用：内核未编译该模块，请先在仓库根目录执行 npm run build",
    });
    return;
  }
  const options = {
    baseUrl,
    ...(apiKey === "" ? {} : { apiKey }),
    ...(typeof payload.apiKeyEnv === "string" && payload.apiKeyEnv.trim() !== ""
      ? { apiKeyEnv: payload.apiKeyEnv.trim() }
      : {}),
    ...(typeof payload.model === "string" && payload.model.trim() !== ""
      ? { model: payload.model.trim() }
      : {}),
  };
  let result;
  try {
    result = await probe(options);
  } catch (error) {
    send({
      type: "provider_test",
      ok: false,
      baseUrl,
      error: redactKey(`连接测试失败：${messageOf(error)}`),
    });
    return;
  }
  const record = typeof result === "object" && result !== null ? result : {};
  if (record.ok !== true) {
    const reason = typeof record.error === "string" ? record.error : "";
    send({
      type: "provider_test",
      ok: false,
      baseUrl,
      error: redactKey(reason === "" ? "连接测试失败：内核未给出原因" : reason),
      ...(typeof record.code === "string" && record.code !== "" ? { code: record.code } : {}),
      ...(typeof record.latencyMs === "number" ? { latencyMs: record.latencyMs } : {}),
    });
    return;
  }
  send({
    type: "provider_test",
    ok: true,
    // The address the operator typed, not the kernel's normalized copy: the
    // settings page keys its card on the string it sent.
    baseUrl,
    // Absent, not `[]`: "the gateway did not list models" is a different fact
    // from "it listed none".
    ...(Array.isArray(record.models)
      ? { models: record.models.filter((entry) => typeof entry === "string") }
      : {}),
    ...(typeof record.latencyMs === "number" ? { latencyMs: record.latencyMs } : {}),
  });
}

// ---------------------------------------------------------------------------
// Corpus OTA (Settings → Knowledge base)
// ---------------------------------------------------------------------------
//
// Three commands, and the split between them is the contract (`docs/operations/corpus-ota.md`
// §6): reading the status never touches the network, checking does, and applying
// only happens because the operator clicked. `getCorpusStatus` is therefore the
// only one the page calls on open — the startup check is the kernel's own job,
// and a settings page that re-checked would turn "opening Settings" into a
// network request the user never asked for.
//
// The `CorpusUpdateState` union is the kernel's (`src/corpus/update.ts`), sent
// through unchanged. This host never re-derives a state: a copied switch here
// would eventually disagree with the one that writes `state.json`, and the page
// would then describe a corpus that is not the one on disk (R3).

const CORPUS_MANIFEST_FILE = "latest.json";

/**
 * Load `corpus.json` the way the kernel does, or say why there is none.
 *
 * `loadCorpusConfig` answers with a discriminated union on purpose: "no file at
 * any level" (`none`), "a file that does not parse" (`invalid`, with the path
 * and the field) and "loaded" are three different situations with three
 * different cures. Collapsing them into one `null` would make a broken file read
 * as "never configured" and send the user looking for a file that is already
 * there (R3).
 *
 * `path` travels with every answer: it is what makes `config_invalid`
 * actionable. On `ok` it is the file the loader actually read (`loaded.path`),
 * not one re-derived from `source` — a second copy of that fact is exactly what
 * drifts when a layout changes. When no file exists at any level it names the
 * one the user can create, `$HARNESS_HOME/corpus.json`, which is the only level
 * this host can see on every install (and the one that outranks the bundled
 * file anyway).
 */
async function readCorpusConfig(modules) {
  const homePath = path.join(harnessHome, CORPUS_CONFIG_FILE);
  let loaded;
  try {
    loaded = await modules.config.loadCorpusConfig({ harnessHome, bundledPath: corpusBundledPath });
  } catch (error) {
    // The loader reports read failures as `invalid` rather than throwing; this
    // is for a shape it did not anticipate, and it still has to become a corpus
    // state rather than a dead host.
    return { config: null, reason: `读取语料配置失败：${messageOf(error)}`, path: homePath };
  }
  if (loaded.kind === "ok") {
    return { config: loaded.config, source: loaded.source, path: loaded.path };
  }
  if (loaded.kind === "invalid") {
    // `reason` already names the offending file and field; the path is for the
    // page's "where to configure this" line, which has to survive a rebuild.
    return { config: null, reason: loaded.reason, path: homePath };
  }
  return { config: null, reason: CORPUS_CONFIG_MISSING, path: homePath };
}

/**
 * First-run seeding: materialise the bundled corpus and wire up the `kb` MCP
 * server.
 *
 * Two facts this closes, both of them "nothing happened on a fresh install":
 * with no `$HARNESS_HOME/mcp.json` the KB server is never started, so the model
 * has no `kb_*` tools; and with no `kb/current` the settings page can only say
 * `unavailable`. Seeding is what makes a fresh install usable without the
 * operator hand-copying a corpus.
 *
 * **Development and packaged differ in exactly one input.** A checkout holds no
 * `resources/corpus/`, so `resourcesRoot` stays `undefined` and the kernel
 * answers `no_bundled_corpus`. That is deliberate, and separate from
 * `corpusBundledPath`: a developer's `~/.embedded/kb` must not be filled with a
 * shipped corpus that then looks like an OTA result. (The shipped `corpus.json`
 * *is* used in a checkout — it says where to fetch, not what the corpus is.)
 *
 * **Nothing here blocks or fails the boot.** Every outcome is reported at most
 * as a warn notice, and only when something actually went wrong: a successful
 * seed and a deliberate skip are both silent, because neither is the
 * operator's problem. `ready` has already been sent by the time this runs, so a
 * slow disk cannot delay the handshake either.
 *
 * Not queued with `enqueueCorpus` on purpose. That queue orders commands the
 * page issued; seeding happens once before anyone can click, and putting it
 * behind the queue would let a status read answer `unavailable` for a corpus
 * that is about to exist.
 */
/**
 * Tell an upgrading user that the config directory was renamed.
 *
 * 2026-12-12: `~/.harness` → `~/.embedded`. Nothing is migrated automatically
 * on purpose — the old directory may hold another product's sessions and keys
 * — so the app starts with an empty configuration and must say so, once, with
 * both paths in the message. Silent emptiness would read as data loss.
 *
 * Runs after `ready` and only when `HARNESS_HOME` was not set explicitly (an
 * override means the user owns the location and is not affected).
 */
function announceLegacyHarnessHome() {
  if (process.env.HARNESS_HOME?.trim()) return;
  try {
    if (!existsSync(legacyHarnessHome()) || existsSync(harnessHome)) return;
    send({
      type: "notice",
      level: "warn",
      text:
        `配置目录已改为 ${harnessHome}（原 ${legacyHarnessHome()}）。旧目录未自动迁移，` +
        "会话、模型服务与权限配置需要重新设置；旧文件仍完整保留在原处。",
    });
  } catch {
    // A notice about the directory must not fail because the directory could
    // not be stat'ed; the next launch tries again.
  }
}

async function seedFirstRun() {
  announceLegacyHarnessHome();
  const modules = await seedModule();
  if (modules === undefined) return;

  const { seed, snapshot } = modules;
  if (typeof seed.seedCorpus !== "function" || typeof seed.seedKbMcpEntry !== "function") {
    return;
  }

  // The layout is the kernel's (§3): deriving these paths here would be a
  // second copy of a contract that already has one owner.
  let layout;
  try {
    layout = snapshot.getKbLayout(harnessHome);
  } catch (error) {
    send({
      type: "notice",
      level: "warn",
      text: `知识库初始化跳过：${messageOf(error)}`,
    });
    return;
  }

  // 1. The corpus itself. Packaged, `roots.distParent` is `resources/`, where
  //    the build puts `corpus/` — the same directory `corpusBundledPath` takes
  //    `corpus.json` from.
  try {
    await seed.seedCorpus({
      harnessHome,
      ...(roots.form === "packaged" ? { resourcesRoot: roots.distParent } : {}),
    });
  } catch (error) {
    // A broken install (unreadable corpus, malformed `latest.json`) has to be
    // visible: the alternative is a knowledge base that quietly is not there.
    send({
      type: "notice",
      level: "warn",
      text: `内置知识库初始化失败：${messageOf(error)}`,
    });
  }

  // 2. The MCP entry, so the model gets the `kb_*` tools and `getKb`/OTA point
  //    at the same root.
  //
  //    Runs in development too, and the kernel skips it when `kb/current` does
  //    not exist. That skip is the whole point of this ordering: writing
  //    `mcp.json` on a machine with no corpus would make `getKb` report a
  //    missing directory instead of falling back to the checkout's
  //    `mcp-servers/kb/kb`, which is strictly worse — and the MCP server it
  //    would launch would answer from an empty root.
  try {
    // The answer is deliberately not branched on. `kb_entry_exists`,
    // `no_current_snapshot`, `kb_server_missing` and `kb_root_env_override` are
    // all legitimate states, not failures: the user configured their own
    // server, this machine has no corpus yet, the kernel's MCP server is not
    // built, or the operator pinned `KB_ROOT`. Announcing any of them at every
    // launch would be noise about a situation the operator created.
    await seed.seedKbMcpEntry({
      harnessHome,
      kernelRoot: roots.distParent,
      currentKbRoot: layout.currentLink,
      inboxPath: path.join(layout.inboxDir, "_inbox.md"),
      mcpModules: { readAppConfig: kernel.readAppConfig, writeMcpServers: kernel.writeMcpServers },
    });
  } catch (error) {
    // This one is a failure: `readAppConfig` refused to read a file it cannot
    // parse, or the write did not land. Either way the operator has to know
    // why the `kb` tools are missing.
    send({
      type: "notice",
      level: "warn",
      text: `知识库 MCP 配置写入失败：${messageOf(error)}`,
    });
  }

  // 3. 嵌入式 server（serial/keil/datasheet）：与 kb 同一套种子规矩。
  //    产物随包分发，server 进程总能启动；没装 Keil 的机器是工具动作
  //    如实报「未安装」，不是连不上。没有这段，全新安装的 agent 领不到
  //    embed_serial 等工具——上一轮「agent 自写 python 脚本抢串口」的根因
  //    正是配置里从来没有这个条目。
  try {
    const result = await seed.seedEmbeddedMcpEntries({
      harnessHome,
      kernelRoot: roots.distParent,
      mcpModules: { readAppConfig: kernel.readAppConfig, writeMcpServers: kernel.writeMcpServers },
    });
    // 写进去了才值得一句话；全跳过（用户配过/产物缺）是安静的。
    if (result.seeded.length > 0) {
      send({
        type: "notice",
        level: "dim",
        text: `已接入嵌入式工具：${result.seeded.join("、")}`,
      });
    }
  } catch (error) {
    send({
      type: "notice",
      level: "warn",
      text: `嵌入式 MCP 配置写入失败：${messageOf(error)}`,
    });
  }
}

/**
 * `latest.json`'s address, joined the way `src/corpus/update.ts` joins it.
 *
 * This is the one piece of the kernel's URL handling copied here, and it is
 * copied because the capturing fetch below has to recognise the manifest
 * response by URL. Validation guarantees the trailing `/` (`corpus-config.ts`),
 * so the two spellings cannot differ today; should that ever change, the
 * capture simply misses and `apply` falls back to re-checking — a slower path,
 * not a wrong one.
 */
function corpusManifestUrl(updateBaseUrl) {
  const base = updateBaseUrl.endsWith("/") ? updateBaseUrl : `${updateBaseUrl}/`;
  return new URL(CORPUS_MANIFEST_FILE, base).toString();
}

function corpusConfigFingerprint(config) {
  // Both fields decide what a manifest means: the address says where it came
  // from, the key says who signed it. A cache that survived either changing
  // would be a manifest the current config never vouched for.
  return `${config.updateBaseUrl}\n${config.publicKeyPem}`;
}

/**
 * Drop a leading UTF-8 BOM.
 *
 * Tested by code point, not by a literal: a U+FEFF pasted into source is
 * invisible in review and dies the moment the file is re-encoded. Same rule and
 * same reason as `stripBom` in `src/corpus/update.ts` and
 * `src/config/corpus-config.ts`.
 */
function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Where the manifest text came from, so the caller can say which it used.
 * Kept as a value rather than a boolean: the log line and the tests both read it.
 */
const CORPUS_MANIFEST_FROM_CACHE = "cache";
const CORPUS_MANIFEST_FROM_CHECK = "check";

/**
 * Run `checkForUpdate` while keeping a copy of the manifest it fetched.
 *
 * The kernel's check returns a state, not the manifest, and `applyUpdate` needs
 * the parsed manifest. Re-fetching it here would mean this host implementing
 * the HTTP-status rules of contract §6.1 — including the one that says a 403
 * from OBS means "not published / no GetObject", never "up to date". That is
 * exactly the rule that must not exist twice. Instead the fetch is wrapped:
 * `checkForUpdate` does all of the talking, and its response body is cloned on
 * the way past.
 *
 * Cloning is what makes this safe: `checkForUpdate` still reads the body from
 * the response it was given, and the copy is only used if the check itself
 * concluded `update_available` — i.e. only after the kernel parsed and verified
 * those bytes. Nothing that failed verification can reach `applyUpdate` through
 * here.
 */
async function checkCorpusWithManifest(modules, config) {
  const manifestUrl = corpusManifestUrl(config.updateBaseUrl);
  let captured = null;
  const recordingFetch = async (url, init) => {
    const response = await globalThis.fetch(url, init);
    if (url === manifestUrl && response.status === 200) {
      try {
        captured = await response.clone().text();
      } catch {
        // The clone is an optimisation. A body that cannot be duplicated leaves
        // `captured` null and the caller re-checks instead.
        captured = null;
      }
    }
    return response;
  };

  const status = await modules.update.checkForUpdate({
    harnessHome,
    config,
    fetchImpl: recordingFetch,
  });
  return { status, manifestText: status.kind === "update_available" ? captured : null };
}

/** A sentence for a state that carries one; the union has no other shape. */
function corpusStatusReason(status) {
  if (status.kind === "up_to_date") {
    return `已安装的语料版本就是 v${status.corpusVersion}，无需更新`;
  }
  if ("reason" in status && typeof status.reason === "string") return status.reason;
  // `bundled` and `unavailable` carry no explanation of their own; reaching
  // here means a check answered with a state only a status read produces.
  return `更新源没有可用的新版清单（当前状态：${status.kind}）`;
}

function sendCorpusKernelMissing() {
  send({
    type: "notice",
    level: "warn",
    text: "语料更新不可用：内核未编译，请先在仓库根目录运行 npm run build",
  });
  // The page needs an answer or it waits forever; `error` is not one of the
  // seven states, and inventing one would be a claim about a corpus this host
  // could not read.
  send({ type: "corpus_status", error: "内核未编译，无法读取语料更新状态（请先 npm run build）" });
}

async function handleCorpusStatus() {
  // Same reason as `getKb`: a seed still copying the bundled corpus would have
  // this answer `unavailable` for a corpus that is about to exist, and nothing
  // would refresh the page afterwards. The seed never throws.
  if (seedFirstRunPromise !== undefined) await seedFirstRunPromise;

  const modules = await corpusModule();
  if (modules === undefined) {
    sendCorpusKernelMissing();
    return;
  }

  const { config, reason, source, path: configPath } = await readCorpusConfig(modules);

  let status = null;
  let readError = "";
  try {
    status = await modules.update.readCorpusStatus({ harnessHome });
  } catch (error) {
    readError = messageOf(error);
  }

  /**
   * Which of the seven states this is.
   *
   * `unavailable` outranks the config verdict: with no `kb/current` there is no
   * corpus to update at all, and pointing the user at `corpus.json` would send
   * them to fix the second thing first. A status read that threw outranks both
   * — it is the one fact here that is not a supported state.
   *
   * `config_invalid` otherwise replaces the stored state rather than sitting
   * beside it, because the update feature genuinely cannot run: contract §2
   * says the knowledge base keeps working while updates report
   * `corpus_config_invalid`.
   */
  let reported;
  if (status === null) {
    reported = { kind: "check_failed", reason: `读取语料状态失败：${readError}`, checkedAt: "" };
  } else if (status.kind === "unavailable") {
    reported = status;
  } else if (config === null) {
    reported = { kind: "config_invalid", reason };
  } else {
    reported = status;
  }

  send({
    type: "corpus_status",
    status: reported,
    ...(source === undefined ? {} : { configSource: source }),
    configPath,
  });
}

async function handleCorpusCheck() {
  // A check started before the seed finished would compare the remote version
  // against a local version that is still being materialised, and could even
  // race `setCurrent`. The seed is a one-off filesystem copy and never throws,
  // so waiting costs at most that copy on the very first launch.
  if (seedFirstRunPromise !== undefined) await seedFirstRunPromise;

  const modules = await corpusModule();
  if (modules === undefined) {
    sendCorpusKernelMissing();
    return;
  }

  const { config, reason, source, path: configPath } = await readCorpusConfig(modules);
  if (config === null) {
    // No request to make: say so in the same shape a failed check uses, so the
    // page has one state machine instead of a special case.
    send({
      type: "corpus_status",
      status: { kind: "config_invalid", reason },
      ...(source === undefined ? {} : { configSource: source }),
      configPath,
    });
    return;
  }

  try {
    const { status, manifestText } = await checkCorpusWithManifest(modules, config);
    if (status.kind === "update_available" && manifestText !== null) {
      corpusManifestCache = {
        fingerprint: corpusConfigFingerprint(config),
        text: manifestText,
        corpusVersion: status.corpusVersion,
      };
    } else if (status.kind !== "update_available") {
      // A check that concludes anything else makes the previous manifest a
      // statement about a source that has since changed (or about a version
      // that is already installed).
      corpusManifestCache = null;
    }
    send({
      type: "corpus_status",
      status,
      ...(source === undefined ? {} : { configSource: source }),
      configPath,
    });
  } catch (error) {
    // `checkForUpdate` is documented as never throwing; this is the belt for a
    // host whose kernel is older or newer than the contract.
    send({
      type: "corpus_status",
      status: {
        kind: "check_failed",
        reason: `检查更新失败：${messageOf(error)}`,
        checkedAt: new Date().toISOString(),
      },
      ...(source === undefined ? {} : { configSource: source }),
      configPath,
    });
  }
}

/**
 * The manifest to install, and where it came from.
 *
 * Two sources, in this order:
 *
 * 1. The text the last successful check fetched and verified, when the config
 *    it was verified under is still the current one. That is what makes "update
 *    to what I was shown" true rather than approximate, and it costs no request.
 * 2. A fresh check, run through the same capturing wrapper — used when there is
 *    no cache or the cache belongs to another config. The kernel decides whether
 *    there is anything to install, so a failed or pointless re-check answers
 *    with its own state instead of a second paraphrase from this host.
 *
 * Either way the text goes through `applyUpdate`, which parses and verifies the
 * signature again before touching disk. Nothing this host fetched is trusted on
 * its own say-so.
 */
async function resolveCorpusManifest(modules, config) {
  const fingerprint = corpusConfigFingerprint(config);
  if (corpusManifestCache !== null && corpusManifestCache.fingerprint === fingerprint) {
    return { ok: true, text: corpusManifestCache.text, from: CORPUS_MANIFEST_FROM_CACHE };
  }

  const { status, manifestText } = await checkCorpusWithManifest(modules, config);
  if (status.kind !== "update_available" || manifestText === null) {
    return { ok: false, status };
  }
  corpusManifestCache = {
    fingerprint,
    text: manifestText,
    corpusVersion: status.corpusVersion,
  };
  return { ok: true, text: manifestText, from: CORPUS_MANIFEST_FROM_CHECK };
}

async function handleCorpusApply() {
  // Same reason as the check: an apply racing the seed would have two writers
  // switching `current` over one `snapshots/` tree.
  if (seedFirstRunPromise !== undefined) await seedFirstRunPromise;

  const modules = await corpusModule();
  if (modules === undefined) {
    sendCorpusKernelMissing();
    return;
  }

  const { config, reason } = await readCorpusConfig(modules);
  if (config === null) {
    send({ type: "corpus_update_result", ok: false, reason });
    return;
  }

  const resolved = await resolveCorpusManifest(modules, config);
  if (!resolved.ok) {
    send({ type: "corpus_update_result", ok: false, reason: corpusStatusReason(resolved.status) });
    // The state may have moved (a re-check can write `check_failed`), so the
    // seven-state display is refreshed rather than left describing a moment
    // before this click.
    await handleCorpusStatus();
    return;
  }

  let manifest;
  try {
    manifest = JSON.parse(stripBom(resolved.text));
  } catch (error) {
    // Unreachable through the cache (the kernel parsed these bytes) but this
    // is the boundary where they become an object again.
    send({
      type: "corpus_update_result",
      ok: false,
      reason: `更新源返回的 latest.json 不是合法 JSON（${messageOf(error)}）`,
    });
    return;
  }

  let result;
  try {
    result = await modules.update.applyUpdate({
      harnessHome,
      config,
      manifest,
      onProgress: (progress) => {
        // The kernel's own counts, forwarded as they happen. No timer, no
        // estimated percentage: a progress line that moves on its own is the
        // fake progress bar this page must not have.
        send({
          type: "corpus_update_progress",
          completed: progress.completed,
          total: progress.total,
          path: progress.path,
          action: progress.action === "reused" ? "reused" : "downloaded",
        });
      },
    });
  } catch (error) {
    result = { ok: false, reason: `更新失败：${messageOf(error)}`, corpusVersionUnchanged: null };
  }

  if (result.ok === true) {
    // The installed version is now on disk; a stale cache would offer to
    // install it again.
    corpusManifestCache = null;
    send({ type: "corpus_update_result", ok: true, corpusVersion: result.corpusVersion });
    // The tree on this page describes the corpus that was just replaced.
    // Re-reading it is the only way it can keep describing what is there.
    void handlers.getKb();
  } else {
    send({
      type: "corpus_update_result",
      ok: false,
      reason: result.reason,
      corpusVersionUnchanged: result.corpusVersionUnchanged ?? null,
    });
  }
  await handleCorpusStatus();
}

/**
 * Commands this host implements. Everything else answers with a warning:
 * the renderer hides those controls, but a stale client or a keyboard
 * shortcut must not look like it worked.
 */
const handlers = {
  init(payload) {
    if (typeof payload.cwd === "string" && payload.cwd !== "" && existsSync(payload.cwd)) {
      cwd = path.resolve(payload.cwd);
    }
    if (payload.locale === "en" || payload.locale === "zh") locale = payload.locale;
    if (typeof payload.mode === "string") mode = payload.mode;

    // A broken or missing providers file must not kill the boot sequence: the
    // operator fixes it on the settings page, and that page needs `state`,
    // `ready` and the rest of the handshake to come up at all. Boot with an
    // empty model list, say so, and keep going.
    providers = {};
    modelList = [];
    providersError = "";
    let missing = false;
    try {
      providers = kernel.loadProviders(harnessHome);
    } catch (error) {
      providersError = messageOf(error);
      // `providers_not_found` is "not configured yet", not a fault: it gets a
      // dim pointer to the settings page instead of a fatal banner.
      missing = error instanceof Error && error.code === "providers_not_found";
      if (!missing) fatal(`providers 不可用：${providersError}`);
    }
    if (typeof kernel.readProviders === "function") {
      try {
        providersPath = kernel.readProviders(harnessHome).providersPath;
      } catch {
        // The path is display-only; the default beside `harnessHome` stands.
      }
    }
    modelList = buildModelList(providers);
    const first = modelList[0]?.id;
    const envModel = process.env.HARNESS_WEB_MODEL?.trim();
    modelRef = envModel !== undefined && envModel !== "" ? envModel : (first ?? "");
    try {
      kernel.resolveModelRef(providers, modelRef);
    } catch {
      modelRef = first ?? "";
    }

    runner = createRunner();
    eventSource = kernel.createLogTailEventSource({ sessionsRoot });
    // Saved run limits apply from the first prompt; a broken file leaves the
    // defaults in place and surfaces on the settings page instead.
    const { config } = readConfigSnapshot();
    if (config !== undefined) runLimits = config.run;
    // The workspace this host opened with is browsable from the first tree
    // request, exactly like one the operator picks later. Without this the
    // files pane greeted every launch with a "refused" notice for the folder
    // the window had just opened in. `init` stays synchronous — the handshake
    // must not wait on the filesystem — so the promise is parked and `getTree`
    // awaits it before listing.
    pendingRoot = cwd === "" ? Promise.resolve(false) : registerRoot(cwd).catch(() => false);
    // The panel owns the COM handle, so the agent's `embed_serial write`
    // leaves a request file for this process to execute — the only process
    // that can. Idle cost is one readdir per tick.
    serialBridge.startMailbox();
    // Same reason as `providers` above: a config file the app cannot parse is
    // an error the settings page shows, not a reason to refuse to boot.
    if (config?.providersError !== undefined) providersError = config.providersError;
    send(stateEvent());
    send({ type: "ready" });
    send(sessionsEvent());
    // The skills are read once here and the same snapshot feeds both pushes,
    // so the settings page and the `/` menu cannot describe two different
    // libraries within one handshake. A kernel without the store still answers
    // with an empty list and no warning: boot is not a place to complain about
    // a module nobody asked for yet, and `getSkills` is where the operator
    // learns it is missing. The empty event is still required — the settings
    // page may open before the store's answer would ever arrive.
    const skills = readSkillsSnapshot();
    send({ type: "skills", ...(skills ?? { skills: [], problems: [] }) });
    // The same catalogue `listCommands` answers with: the popup must be usable
    // before the renderer's own `listCommands` arrives, and two sources for one
    // list is how they drift apart.
    send({ type: "commands", commands: commandCatalogue(skills) });
    send({ type: "setup_checklist", checks: [] });
    send({ type: "locale", locale });
    // The catalog is an enhancement, so it is fetched **after** `ready` and
    // never awaited by the handshake: a gateway that is slow, down, or does
    // not implement the extension must not delay the window. When the answer
    // arrives and it actually changes the stop list, a fresh `state` is sent
    // so an open panel catches up instead of waiting for the next launch.
    if (modelCatalog === undefined) {
      // **One** follow-up `state`, unconditionally.
      //
      // Trying to send it only when the stop list changed looked cheaper and
      // was wrong twice over: the comparison ran before the catalog had been
      // assigned (so it always matched), and a gateway whose catalog does not
      // change this model's stops is a perfectly ordinary case — the client
      // still benefits from knowing the question has been answered. One extra
      // event on boot costs nothing the renderer can perceive.
      //
      // `refreshCatalog` memoizes, so a second `init` (reload, model change)
      // does not fire a second network call or a second event.
      refreshCatalog()
        .then(() => send(stateEvent()))
        .catch(() => undefined);
    }
    if (missing) {
      send({
        type: "notice",
        level: "dim",
        text: "尚未配置模型服务，请在设置 → 模型服务中填写",
      });
    } else if (providersError !== "") {
      // Already announced through `fatal` above; the settings page repeats it
      // with the path so the user can go and fix the file.
      send({
        type: "notice",
        level: "dim",
        text: `模型服务配置有误：${providersError}。可在设置 → 模型服务中修改`,
      });
    }

    // First-run seeding runs *after* the handshake, not inside it: a fresh
    // install may have a corpus to copy and a disk to wait on, and `init` must
    // not make `ready` wait on the filesystem. Parked like `pendingRoot` above,
    // and swallowed for the same reason — `seedFirstRun` reports its own
    // failures as notices, so a rejected promise here would only duplicate them.
    if (seedFirstRunPromise === undefined) {
      seedFirstRunPromise = seedFirstRun().catch(() => undefined);
    }
  },

  prompt(payload) {
    return handlePrompt(payload.text);
  },

  abort() {
    // The compaction check comes before the runner guard: a compaction holds
    // no runner entry, and a host whose runner was never built must still be
    // able to stop one.
    if (runner === undefined && compactAbort === undefined) return;
    handleAbort();
  },

  /**
   * `/compact` — run the kernel's compaction on the open session.
   *
   * Not returned to the command queue for the same reason `testProvider` is
   * not: the summary is one model call and can take as long as the gateway
   * does, and `abort` must still reach `handleAbort` while it runs. That
   * handler knows to stop this first.
   */
  compact() {
    void handleCompact();
  },

  permission(payload) {
    if (runner === undefined) return;
    handlePermission(payload.id, payload.answer);
  },

  newSession() {
    if (runner === undefined) return;
    handleNewSession();
  },

  loadSession(payload) {
    if (runner === undefined) return;
    // `atSeq` is optional: absent opens the whole log, present replays a
    // prefix. Validated here rather than inside `handleLoadSession` so a bad
    // number is answered before the session files are read.
    const atSeq = requestedAtSeq(payload);
    if (atSeq === null) {
      send({
        type: "notice",
        level: "warn",
        text: `会话未打开：atSeq 必须是非负整数（收到 ${JSON.stringify(payload.atSeq)}）`,
      });
      return;
    }
    return handleLoadSession(payload.id, atSeq);
  },

  /**
   * Open a finished subagent's log, read-only.
   *
   * Two ids rather than a path: the host never takes a caller's string as a
   * path segment, and `subagentSessionDir` is the one place that decides what
   * a legal pair is. `atSeq` follows the same rule as `loadSession` and is
   * refused here for the same reason — before any file is read.
   */
  loadSubagent(payload = {}) {
    if (runner === undefined) return;
    const atSeq = requestedAtSeq(payload);
    if (atSeq === null) {
      send({
        type: "notice",
        level: "warn",
        text: `子代理会话未打开：atSeq 必须是非负整数（收到 ${JSON.stringify(payload.atSeq)}）`,
      });
      return;
    }
    return handleLoadSubagent(payload.parentId, payload.childId, atSeq);
  },

  /**
   * The sidebar's list: filter, then one page of it.
   *
   * `status` has no reliable source for two of its three values: the host
   * knows which session is running (`working`), but nothing records "waiting
   * for the operator" or "failed" for a saved conversation — the kernel's log
   * does not carry a per-session error state that survives a reload. Rather
   * than guess those two, they are dropped and the renderer is told, so an
   * empty sidebar reads as "not supported" instead of "no matches".
   */
  listSessions(payload = {}) {
    const query = {
      includeArchived: payload.includeArchived === true,
      limit:
        Number.isSafeInteger(payload.limit) && payload.limit > 0
          ? payload.limit
          : DEFAULT_SESSION_LIMIT,
    };
    if (typeof payload.cwd === "string" && payload.cwd !== "") query.cwd = payload.cwd;
    if (payload.status === "working") {
      query.status = "working";
    } else if (payload.status === "needs-input" || payload.status === "error") {
      send({
        type: "notice",
        level: "dim",
        text: `会话筛选“${payload.status}”暂不可用；已显示全部会话`,
      });
    }
    // Remembered, not one-shot: the pushes that follow (a turn ending, a row
    // being archived) must answer with the same filter, or the filter chip in
    // the sidebar would describe a list the host no longer applies.
    sessionListQuery = query;
    send(sessionsEvent(query));
  },

  /**
   * Render the open conversation as Markdown and hand it to the window.
   *
   * The log is the source, not the transcript: a scrolled or partly rebuilt
   * DOM would export what happens to be drawn.
   */
  exportSession() {
    if (sessionId === "") {
      send({ type: "notice", level: "warn", text: "没有可导出的对话" });
      return;
    }
    let events;
    try {
      events = sessions.detail(sessionId).events;
    } catch (error) {
      send({ type: "notice", level: "warn", text: `导出失败：${messageOf(error)}` });
      return;
    }
    const title = titleFor(sessions.list().find((entry) => entry.id === sessionId) ?? { id: sessionId, createdAt: "" });
    send({
      type: "export_ready",
      markdown: kernel.protocol.sessionMarkdown(events, { title }),
      filename: kernel.protocol.sessionExportName(sessionId, title),
    });
  },

  setMode(payload) {
    const presets = ["read-only", "workspace-write", "diagnose", "danger-full-access"];
    if (!presets.includes(payload.mode)) return;
    const previous = mode;
    if (previous === payload.mode) return;
    mode = payload.mode;
    // The preset is read when a run *starts*, so a switch made mid-turn cannot
    // change what the operator already approved — and blocking it was worse
    // than allowing it: `ctx.running` is cleared only by a kernel `done` /
    // `interrupted` event, so one turn that ended without either left the
    // switch dead for the rest of the session, silently. Storing the choice
    // now and letting the next run pick it up is both safe and what the label
    // promises.
    // Rebuild only when no turn is open: closing a runner out from under a
    // live run would drop its session registry entry.
    if (!ctx.running) {
      void runner?.close();
      runner = createRunner();
    }
    send(stateEvent());
    send({
      type: "notice",
      level: "dim",
      text: ctx.running
        ? `权限模式：${previous} → ${mode}（本轮结束后生效）`
        : `权限模式：${previous} → ${mode}`,
    });
  },

  /**
   * The settings page's permissions form.
   *
   * It writes the file for the *next* host launch, but the operator changed
   * the switch expecting the switch to move: leaving the live mode untouched
   * made "完全访问" a setting that appeared to do nothing while every write
   * still asked. The running mode is now applied here too — through the same
   * guard as the composer's menu, so a mid-run change is still refused with
   * the same notice rather than silently deferred to the next launch.
   */
  async savePermissions(payload) {
    const wanted = payload.permissions;
    if (typeof wanted !== "object" || wanted === null) {
      settingsNotice("behavior", "缺少 permissions 对象");
      return;
    }
    const presets = ["read-only", "workspace-write", "diagnose", "danger-full-access"];
    const wantedPreset = wanted.preset;
    const switchesMode = typeof wantedPreset === "string" && presets.includes(wantedPreset) && wantedPreset !== mode;
    if (switchesMode && ctx.running) {
      send({ type: "notice", level: "warn", text: "运行中不能切换权限模式；新预设已保存，下一轮生效" });
    }
    try {
      await kernel.writePermissionConfig(harnessHome, wanted);
    } catch (error) {
      settingsNotice("behavior", `权限配置未保存：${messageOf(error)}`);
      return;
    }
    if (switchesMode && !ctx.running) {
      mode = wantedPreset;
      void runner?.close();
      runner = createRunner();
    }
    configEvent();
    send(stateEvent());
  },

  /**
   * Pick the model for the next run.
   *
   * Only references that exist in `providers.json` are accepted: the runner
   * resolves the reference itself and a typo would surface as a failed turn
   * rather than a rejected choice. The current session keeps its model (the
   * kernel refuses to resume under a different one), so this takes effect on
   * the next new conversation and the notice says so.
   */
  setModel(payload) {
    const wanted = typeof payload.model === "string" ? payload.model : "";
    try {
      kernel.resolveModelRef(providers, wanted);
    } catch {
      send({ type: "notice", level: "warn", text: `模型不在 providers.json 中：${wanted}` });
      return;
    }
    if (ctx.running) {
      send({ type: "notice", level: "warn", text: "运行中不能切换模型" });
      return;
    }
    modelRef = wanted;
    // 换模型可能就是换 provider：缓存是**按 provider** 存的，但内存里这一份是
    // 上一个 provider 的。清掉重取，否则新 provider 的模型会一直查不到能力
    // （2026-11-10：`wb` → `deepseek` 时就卡在这里，那个 key 明明报了三个档）。
    invalidateCatalog();
    refreshCatalog()
      .then(() => send(stateEvent()))
      .catch(() => undefined);
    void runner?.close();
    runner = createRunner();
    send(stateEvent());
    if (sessionId !== "") {
      send({
        type: "notice",
        level: "dim",
        text: "模型仅对新建会话生效；当前会话沿用启动时的模型",
      });
    }
  },

  /**
   * Re-read `providers.json`.
   *
   * The file is the source of truth and is edited by hand, so a reload is the
   * only way an edited model list reaches the picker. A broken file leaves the
   * loaded list alone rather than emptying the picker.
   */
  refreshModels() {
    let next;
    try {
      next = kernel.loadProviders(harnessHome);
    } catch (error) {
      send({
        type: "notice",
        level: "warn",
        text: `providers.json 读取失败：${error instanceof Error ? error.message : String(error)}`,
      });
      return;
    }
    providers = next;
    // A new provider set may point somewhere else entirely, so the capability
    // table describes a gateway nobody is talking to any more. Drop it: the
    // next `effortChoices()` re-reads the cache, and a stale table would put
    // stops on the panel for a model this gateway does not have.
    invalidateCatalog();
    refreshCatalog().catch(() => undefined);
    modelList = buildModelList(providers);
    const stillValid = modelList.some((model) => model.id === modelRef);
    if (!stillValid) modelRef = modelList[0]?.id ?? "";
    send({ type: "models", models: modelList, model: modelRef, source: "providers.json" });
    send(stateEvent());
  },

  /**
   * Change the working directory for the next conversation.
   *
   * The kernel fixes a session's workdir in its header and refuses to resume
   * under another one, so this only affects a session that is about to be
   * created — the renderer calls it from the sidebar's "new session in this
   * project" control.
   */
  async setCwd(payload) {
    const next = typeof payload.cwd === "string" ? payload.cwd : "";
    if (next === "" || !existsSync(next)) {
      send({ type: "notice", level: "warn", text: `目录不存在：${next}` });
      return;
    }
    if (ctx.running) {
      send({ type: "notice", level: "warn", text: "运行中不能切换工作目录" });
      return;
    }
    if (sessionId !== "") {
      send({
        type: "notice",
        level: "dim",
        text: "工作目录仅对新建会话生效；先新建会话再继续",
      });
      return;
    }
    cwd = path.resolve(next);
    ctx = kernel.protocol.createContext({ cwd });
    void runner?.close();
    runner = createRunner();
    // Whatever this host runs in is also what the files pane may browse; kept
    // here so `setCwd` and `setWorkspace` cannot disagree about the boundary.
    // A failure is not fatal — the tree request will carry the reason.
    pendingRoot = registerRoot(cwd).catch(() => false);
    await settleRoot();
    send(stateEvent());
  },

  /**
   * Open a folder as the workspace: register it for browsing, then adopt it.
   *
   * Registration and the cwd switch are two different things and both are
   * needed — a folder the tree may list is not necessarily where the next
   * session runs. Delegating the second half to `setCwd` keeps one set of
   * rules (refuse while running, only affects a new session) instead of a
   * second copy that could drift from it.
   */
  async setWorkspace(payload = {}) {
    const wanted = typeof payload.path === "string" ? payload.path.trim() : "";
    if (wanted === "") {
      send({ type: "notice", level: "warn", text: "目录路径为空" });
      return;
    }
    // Refuse before registering: registering a folder the switch will then
    // refuse would widen what the tree can read for no effect.
    if (ctx.running) {
      send({ type: "notice", level: "warn", text: "运行中不能切换工作目录" });
      return;
    }
    let registered;
    try {
      registered = await registerRoot(wanted);
    } catch (error) {
      send({ type: "notice", level: "warn", text: `工作区切换失败：${messageOf(error)}` });
      return;
    }
    // Full `setCwd` semantics, including the "new sessions only" notice and
    // the `state` that carries the new `cwd`. The resolved path the kernel
    // returned is used, not the raw string: `setCwd` resolves again and the
    // two spellings must agree, or the tree would open somewhere the session
    // does not run.
    return handlers.setCwd({
      cwd: typeof registered === "string" && registered !== "" ? registered : wanted,
    });
  },

  setLocale(payload) {
    if (payload.locale !== "en" && payload.locale !== "zh") return;
    locale = payload.locale;
    send({ type: "locale", locale });
    send(stateEvent());
  },

  setUiPreference(payload) {
    send({ type: "ui_preference", key: payload.key, value: payload.value });
  },

  /**
   * The values this host owns.
   *
   * Display preferences are the renderer's: it keeps them in localStorage and
   * has no way to push them here. Sending placeholders for them (`theme:
   * "dark"`, `fontScale: 1`) made opening Settings reset whatever the user had
   * chosen, so the fields are simply absent — the renderer only applies what it
   * receives.
   */
  getSettings() {
    configEvent();
  },

  /**
   * Where the knowledge base is and what is under it.
   *
   * The root is not `$HARNESS_HOME/kb`: the real corpus lives wherever the KB
   * MCP server's `KB_ROOT` points (default `<repo>/mcp-servers/kb/kb`). The
   * kernel's `resolveKbRoot` owns that precedence so this handler cannot drift
   * from what the MCP server itself would read; `source` and `note` travel to
   * the settings page, which has to be able to say "not found" instead of
   * drawing an empty knowledge base (R3).
   */
  async getKb() {
    const located = await kbModule();
    if (typeof located?.resolveKbRoot !== "function" || typeof located.scanKbRoot !== "function") {
      // A `dist/` built before the locator landed. One settings-page command
      // must not take the host down, so the failure is reported and the
      // renderer's pending request is released with an empty answer.
      send({
        type: "notice",
        level: "warn",
        text: "知识库不可用：内核未编译，请先 npm run build",
      });
      send({
        type: "kb",
        kb: { root: "", source: "none", fileCount: 0, indexPresent: false, truncated: false, tree: [] },
      });
      return;
    }
    // Settle the first-run seed first: it may be writing `mcp.json` right now,
    // and a root resolved a moment earlier would describe a corpus that is
    // already superseded. The seed never throws, so this cannot turn a page
    // opening into a failure.
    if (seedFirstRunPromise !== undefined) await seedFirstRunPromise;
    const location = located.resolveKbRoot({ harnessHome, repoRoot });
    try {
      const scan = await located.scanKbRoot(location.root);
      send({
        type: "kb",
        kb: {
          ...location,
          fileCount: scan.fileCount,
          indexPresent: scan.indexPresent,
          truncated: scan.truncated,
          tree: scan.tree,
        },
      });
    } catch (error) {
      // A read failure is a fact the page shows, not a reason to send nothing.
      send({
        type: "kb",
        kb: {
          ...location,
          fileCount: 0,
          indexPresent: false,
          truncated: false,
          tree: [],
          error: messageOf(error),
        },
      });
    }
  },

  /**
   * What the corpus updater knows, without asking anyone.
   *
   * The knowledge-base page calls this when it opens. It must not reach the
   * network: opening Settings is not a request to check for updates, and the
   * startup check (contract §6) has already written whatever `state.json` is
   * going to say. `readCorpusStatus` is the kernel's own reader of that file,
   * so the seven states here are the same seven the update path produces.
   */
  getCorpusStatus() {
    // Queued as well, not answered from beside the queue: a status read that
    // overtook a running apply would describe the corpus as it was before the
    // install, and the page would show the old version until the next visit.
    void enqueueCorpus(handleCorpusStatus);
  },

  /**
   * Ask the update source. **This touches the network**, so it only ever runs
   * from the operator's click.
   *
   * Not returned to the NDJSON command queue for the same reason
   * `testProvider` is not: a check waits on a request with the kernel's own
   * timeout (30 s), and the rest of the window must keep answering while it
   * does. Corpus commands are ordered among themselves by `enqueueCorpus`, so
   * "check, then update" from one page cannot interleave.
   */
  checkCorpusUpdate() {
    void enqueueCorpus(handleCorpusCheck);
  },

  /**
   * Install the version the last check reported. Also a network operation —
   * every changed file is downloaded — and it is the operator's click that
   * starts it, never the page opening (contract §6: no automatic apply).
   */
  applyCorpusUpdate() {
    void enqueueCorpus(handleCorpusApply);
  },

  /**
   * Write one config file, then answer with a fresh snapshot.
   *
   * A validation error leaves the file alone and comes back as a warning the
   * settings page shows inline; the page never closes on a failed save.
   */
  async saveMcpServer(payload) {
    // Same reasoning as `getKb` (line 3350): the first-run seed rewrites
    // `mcp.json` whole, and a save that reads its snapshot before the seed
    // finishes would be overwritten by the seed's later write — the user's
    // entry silently disappears. Settling the seed first makes the read here
    // observe the post-seed file, so the append below wins.
    if (seedFirstRunPromise !== undefined) await seedFirstRunPromise;
    const { config } = readConfigSnapshot();
    const existing = config?.mcpServers ?? [];
    const wanted = payload.server;
    if (typeof wanted !== "object" || wanted === null) {
      settingsNotice("mcp", "缺少 server 对象");
      return;
    }
    const name = String(wanted.name ?? "").trim();
    const next = existing.filter((entry) => entry.name !== name);
    next.push({
      name,
      command: String(wanted.command ?? "").trim(),
      ...(String(wanted.args ?? "").trim() === ""
        ? {}
        : { args: String(wanted.args).trim().split(/\s+/) }),
      ...(String(wanted.cwd ?? "").trim() === "" ? {} : { cwd: String(wanted.cwd).trim() }),
      ...(wanted.timeoutMs === undefined || wanted.timeoutMs === null || wanted.timeoutMs === ""
        ? {}
        : { timeoutMs: Number(wanted.timeoutMs) }),
      disabled: wanted.disabled === true,
    });
    try {
      await kernel.writeMcpServers(harnessHome, next);
    } catch (error) {
      settingsNotice("mcp", `MCP 配置未保存：${messageOf(error)}`);
      return;
    }
    configEvent();
  },

  async removeMcpServer(payload) {
    // Same race as `saveMcpServer` above.
    if (seedFirstRunPromise !== undefined) await seedFirstRunPromise;
    const { config } = readConfigSnapshot();
    const name = String(payload.name ?? "");
    const next = (config?.mcpServers ?? []).filter((entry) => entry.name !== name);
    if (next.length === (config?.mcpServers ?? []).length) {
      settingsNotice("mcp", `没有名为 ${name} 的 MCP server`);
      return;
    }
    try {
      await kernel.writeMcpServers(harnessHome, next);
    } catch (error) {
      settingsNotice("mcp", `MCP 配置未保存：${messageOf(error)}`);
      return;
    }
    configEvent();
  },

  async saveRunLimits(payload) {
    const wanted = payload.run;
    if (typeof wanted !== "object" || wanted === null) {
      settingsNotice("behavior", "缺少 run 对象");
      return;
    }
    // The settings page writes the file whole and does not know about the
    // effort table (it is filled by the composer's popover, not by that form).
    // Carrying the host's copy through means saving `maxTurns` cannot silently
    // erase which level each model was set to; a caller that does send the
    // field still wins, because its value is what is being written.
    const merged = wanted.reasoningEffortByModel === undefined
      ? { ...wanted, reasoningEffortByModel: { ...effortTable() } }
      : wanted;
    try {
      runLimits = await kernel.writeRunLimits(harnessHome, merged);
    } catch (error) {
      settingsNotice("behavior", `运行参数未保存：${messageOf(error)}`);
      return;
    }
    if (ctx.running) {
      send({ type: "notice", level: "dim", text: "运行参数将在下一回合生效" });
    }
    configEvent();
  },

  /**
   * Write the whole `providers.json`.
   *
   * The renderer's settings page edits the file as one object, so this takes
   * the object whole rather than a patch. `writeProviders` validates before it
   * touches disk, which is what keeps an invalid edit from destroying the file
   * the user was trying to fix — the same reason the other writers re-read
   * from disk afterwards instead of trusting what was passed in.
   */
  async saveProviders(payload = {}) {
    const wanted = payload.providers;
    if (typeof wanted !== "object" || wanted === null || Array.isArray(wanted)) {
      settingsNotice("connection", "缺少 providers 对象");
      return;
    }
    try {
      await kernel.writeProviders(harnessHome, wanted);
    } catch (error) {
      settingsNotice("connection", `模型配置未保存：${messageOf(error)}`);
      return;
    }
    // Re-read rather than reuse `wanted`: the file is the source of truth, and
    // a normalization difference between what was sent and what was written
    // must not leave the picker disagreeing with the disk.
    try {
      const loaded = kernel.loadProviders(harnessHome);
      providers = loaded;
      providersError = "";
      // Same reason as `saveProviders`: the table belongs to the gateway that
      // was configured when it was fetched.
      invalidateCatalog();
      refreshCatalog().catch(() => undefined);
    } catch (error) {
      providers = {};
      providersError = messageOf(error);
      modelList = [];
      modelRef = "";
      settingsNotice("connection", `模型配置已写入但无法读回：${providersError}`);
      configEvent();
      return;
    }
    modelList = buildModelList(providers);
    const previousModel = modelRef;
    const stillValid = modelList.some((model) => model.id === modelRef);
    if (!stillValid) modelRef = modelList[0]?.id ?? "";
    // Only the model reference is baked into the runner at construction; the
    // provider itself (`baseUrl`, `apiKeyEnv`) is re-read on every run. So a
    // rebuild is needed exactly when the selected model changed or vanished.
    if (modelRef !== previousModel) {
      void runner?.close();
      runner = createRunner();
      if (ctx.running) {
        send({ type: "notice", level: "dim", text: "模型配置将在下一回合生效" });
      }
    }
    send({ type: "models", models: modelList, model: modelRef, source: "providers.json" });
    send(stateEvent());
    configEvent();
  },

  /**
   * Probe one model gateway for the settings page.
   *
   * Deliberately not returned to the command queue: a probe can take the
   * kernel's full timeout, and `abort` / `listSessions` must still answer while
   * the operator waits. `handleTestProvider` catches everything itself, so
   * there is no unhandled rejection behind the `void`.
   */
  testProvider(payload = {}) {
    void handleTestProvider(payload);
  },

  /**
   * Rename, pin or archive a saved conversation.
   *
   * Renaming the open session is allowed: the title lives beside the log, so
   * the transcript and the header are untouched, and the sidebar redraws from
   * the same list the host just sent.
   */
  async sessionFlags(payload) {
    const id = String(payload.id ?? "");
    if (id === "") return;
    const admin = kernel.createSessionAdmin({ harnessHome });
    try {
      await admin.update(id, {
        ...(payload.title !== undefined ? { title: payload.title } : {}),
        ...(payload.pinned !== undefined ? { pinned: payload.pinned === true } : {}),
        ...(payload.archived !== undefined ? { archived: payload.archived === true } : {}),
      });
    } catch (error) {
      send({ type: "notice", level: "warn", text: `会话未更新：${messageOf(error)}` });
      return;
    }
    send(sessionsEvent());
  },

  /**
   * Archive several conversations in one go — the sidebar's "remove
   * workspace".
   *
   * A workspace has no manifest of its own: the sidebar derives it by
   * grouping sessions on `cwd`, so "remove this workspace" can only mean
   * "archive the conversations inside it". Deleting the folder is not an
   * option — it is the user's real project directory — and deleting the
   * session directories would be unrecoverable, while archiving is a
   * reversible flag in `meta.json`.
   *
   * The renderer sends **ids**, not a cwd. It already knows which rows the
   * group contains, and it is the only place that owns the workspace key
   * (`normalizeCwd`: `G:\x` and `G:/x` are one workspace there). Copying that
   * rule into the host would give the same fact two definitions that can
   * drift; an id list has nothing to normalize.
   *
   * Partial failure is reported, not rolled back: the sessions that could be
   * archived stay archived. The one that failed keeps its previous state and
   * is named with its reason (R3).
   */
  async archiveSessions(payload) {
    const raw = Array.isArray(payload.ids) ? payload.ids : [];
    const ids = [...new Set(raw.map((value) => String(value ?? "")).filter((id) => id !== ""))];
    if (ids.length === 0) {
      send({ type: "notice", level: "warn", text: "没有可归档的会话" });
      return;
    }
    const admin = kernel.createSessionAdmin({ harnessHome });
    const failed = [];
    let archived = 0;
    for (const id of ids) {
      if (!kernel.isValidSessionId(id)) {
        failed.push({ id, reason: "非法的会话 id" });
        continue;
      }
      try {
        await admin.update(id, { archived: true });
        archived += 1;
      } catch (error) {
        failed.push({ id, reason: messageOf(error) });
      }
    }
    send({ type: "sessions_archived", archived, failed });
    // The list is pushed from the host so the sidebar redraws from the same
    // data every other mutation answers with — a renderer-side guess could
    // disagree with what the meta files now say.
    send(sessionsEvent());
  },

  /**
   * Delete a saved conversation. The open one may be deleted too.
   *
   * It used to be refused ("不能删除当前打开的会话") with the advice to start a new
   * conversation first — which asked the operator to do the cleanup by hand for
   * a delete they had already asked for (2026-11-09). Deleting the open one now
   * closes it exactly the way a new conversation does: the transcript empties,
   * the composer comes back, and the session row leaves the sidebar. That is
   * `handleNewSession`, reused rather than reimplemented — a second "return to
   * the start" path would drift from the first.
   *
   * Order matters: the files go first, and the screen only resets once they are
   * really gone. A delete that fails must leave the operator reading the
   * conversation they still have, not staring at an empty window while the
   * transcript is still on disk.
   */
  async deleteSession(payload) {
    const id = String(payload.id ?? "");
    if (id === "") return;
    const deletingOpen = id === sessionId;
    if (deletingOpen && ctx.running) {
      // The same guard every other session-level command has: a live turn owns
      // the log, and pulling the directory out from under it would fail the
      // run with an I/O error instead of the sentence the operator needs.
      send({ type: "notice", level: "warn", text: "当前回合尚未结束，请先停止或等待" });
      return;
    }
    const admin = kernel.createSessionAdmin({ harnessHome });
    try {
      await admin.remove(id);
    } catch (error) {
      send({ type: "notice", level: "warn", text: `会话未删除：${messageOf(error)}` });
      return;
    }
    // Keys are `id@createdAt`, not the bare id — deleting by id alone left
    // every entry in place, so a later session reusing the id would have
    // inherited this one's title.
    for (const key of [...titleCache.keys()]) {
      if (key.startsWith(`${id}@`)) titleCache.delete(key);
    }
    if (deletingOpen) {
      handleNewSession();
      return;
    }
    send(sessionsEvent());
  },

  async forkSession(payload) {
    const id = String(payload.id ?? "");
    if (id === "") return;
    if (ctx.running) {
      send({ type: "notice", level: "warn", text: "当前回合尚未结束，请先停止或等待" });
      return;
    }
    // Optional fork position (OPT-37): absent means "the end of the log", as
    // before. A present value must be a non-negative integer — a typo must not
    // silently fork at the end, which is what dropping the field did. The
    // rule itself lives in `requestedAtSeq`, shared with `loadSession`: the
    // two commands take the same argument and may not disagree about what it
    // means. The upper bound is the kernel's to check (it owns the log's
    // last seq), so its own message ("atSeq 必须是 0..N 之间的整数") goes out
    // verbatim rather than a bound derived here from a second read.
    const atSeq = requestedAtSeq(payload);
    if (atSeq === null) {
      send({
        type: "notice",
        level: "warn",
        text: `会话未分叉：atSeq 必须是非负整数（收到 ${JSON.stringify(payload.atSeq)}）`,
      });
      return;
    }
    const admin = kernel.createSessionAdmin({ harnessHome });
    let outcome;
    try {
      outcome = atSeq === undefined ? await admin.fork(id) : await admin.fork(id, atSeq);
    } catch (error) {
      send({ type: "notice", level: "warn", text: `会话未分叉：${messageOf(error)}` });
      return;
    }
    send(sessionsEvent());
    send({ type: "notice", level: "dim", text: `已从该会话分叉出 ${outcome.sessionId}` });
    return handleLoadSession(outcome.sessionId);
  },

  /**
   * Preview one text file.
   *
   * Only the workspace and the open session's directory are readable: the
   * renderer string is not a trusted path, and a preview is the one place a
   * bad path would otherwise be followed straight off the machine.
   */
  getFile(payload = {}) {
    const requested = payload.path;
    if (typeof requested !== "string" || requested.trim() === "") {
      send({ type: "error", message: "缺少文件路径" });
      return;
    }
    // A relative path is taken against the workspace, which is what the
    // renderer means by `getFile({ path: "src/x.ts" })`.
    const absolute = path.resolve(cwd, requested);
    if (!isAllowedPath(absolute)) {
      send({ type: "notice", level: "warn", text: `路径不在工作目录内：${requested}` });
      return;
    }
    readPreview(absolute, requested);
  },

  /**
   * Choose the reasoning effort for the next run of the selected model.
   *
   * The value is real: it lands in `run.json` (keyed by model reference, so a
   * later restart and a model switch both keep their own choice) and
   * `handlePrompt` hands it to the kernel, which puts it on the wire as
   * `reasoning_effort`.
   *
   * Refusals are specific rather than generic. A model that never declared
   * `supportsReasoning` gets a warning naming the field to edit; an unknown
   * value gets the accepted set. Either way nothing is written and no `state`
   * is sent — a `state` is the host's claim that the value now applies, and
   * that would be false.
   *
   * The accepted set is **tiers ∪ protocol values**. Tiers are what the slider
   * sends; protocol values stay accepted because a `run.json` written before
   * the tiers existed holds them, and a value the kernel can legitimately send
   * being refused here would strand that choice with no way to keep it. Both
   * vocabularies are stored verbatim (the kernel's `run.json` schema takes
   * either) and resolved to a protocol value when the run starts: a tier is
   * mapped through this model's `effortMap`, a protocol value goes as itself.
   */
  async setEffort(payload = {}) {
    const wanted = typeof payload.effort === "string" ? payload.effort : "";
    const cfg = currentModelCfg();
    if (cfg === undefined) {
      send({ type: "notice", level: "warn", text: "没有可用模型，无法设置推理强度" });
      return;
    }
    // Same rule as `effortChoices`: a gateway that reports the model's levels
    // knows better than an absent declaration (2026-11-10). `supportsReasoning:
    // false` still wins — the code below only runs when the declaration is
    // missing *and* the catalog is silent.
    const capabilityNow = catalogFor(modelRef);
    const catalogSaysYes = capabilityNow?.efforts !== undefined && capabilityNow.efforts.length > 0;
    if (!kernel.supportsReasoning(cfg) && !catalogSaysYes) {
      // `auto` is still accepted: it means "send nothing", which is exactly
      // what this model's requests do, so refusing it would be false. Anything
      // else is refused, naming the model and the field to edit — "unsupported"
      // alone sends the operator hunting.
      if (wanted === "auto") {
        delete effortTable()[modelRef];
        if (!(await persistEffort())) return;
        send(stateEvent());
        return;
      }
      send({
        type: "notice",
        level: "warn",
        text: `${modelRef} 不接受推理强度参数（providers.json 里该模型未声明 supportsReasoning），当前只支持 auto`,
      });
      return;
    }
    // Accepted: `auto`, any tier key, any protocol value the catalog says this
    // model takes, and the historical safe values (an old `run.json` may hold
    // one). The catalog's set is what makes `xhigh` / `max` acceptable at all —
    // the kernel's own whitelist deliberately stops at `high`, because it has
    // no way to know a gateway that accepts more.
    const capability = capabilityNow;
    const accepted = typeof kernel.acceptedEfforts === "function"
      ? kernel.acceptedEfforts(cfg, capability)
      : undefined;
    const inAccepted = Array.isArray(accepted) && accepted.includes(wanted);
    if (wanted !== "auto" && !kernel.isEffortTier(wanted) && !kernel.isReasoningEffort(wanted) && !inAccepted) {
      send({
        type: "notice",
        level: "warn",
        text: `不支持的推理强度：${JSON.stringify(wanted)}；该模型支持 auto, `
          + `档位 ${[...kernel.EFFORT_TIERS].join(", ")}, 协议值 ${EFFORT_LEVELS.join(", ")}`
          + (Array.isArray(accepted) && accepted.length > 0
            ? `；网关报告该模型接受 ${accepted.join(", ")}`
            : ""),
      });
      return;
    }
    const table = effortTable();
    const previous = table[modelRef];
    if (wanted === "auto") {
      // "auto" is the absence of a choice, not a level: remove the entry so a
      // future default in providers.json applies again.
      delete table[modelRef];
    } else {
      table[modelRef] = wanted;
    }
    // Awaited, not fired and forgotten: the command queue runs one command at a
    // time, so awaiting here means the `state` below is only sent after the
    // value is on disk. A write that failed has already put the old value back
    // and said so, and this returns without claiming success.
    if (!(await persistEffort())) {
      if (previous === undefined) delete table[modelRef];
      else table[modelRef] = previous;
      return;
    }
    send(stateEvent());
    // The settings page keeps its own copy of `run.json` and writes it back
    // whole on every control it owns. Without this push that copy still has the
    // pre-click table, and the next `maxTurns` edit would revert this choice.
    configEvent();
  },

  /**
   * The settings page's one write that is not a config file.
   *
   * Only the locale is accepted, and only by forwarding to the same path the
   * language menu uses. Everything else is refused: a general settings write
   * would let any client change fields this host does not own, and the real
   * config entry points are `saveMcpServer` / `savePermissions` /
   * `saveRunLimits`.
   */
  saveSettings(payload = {}) {
    const settings = payload.settings;
    if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
      send({ type: "notice", level: "warn", text: "缺少 settings 对象" });
      return;
    }
    const keys = Object.keys(settings);
    const localeWanted = settings.locale;
    if (localeWanted !== undefined && localeWanted !== "en" && localeWanted !== "zh") {
      send({ type: "notice", level: "warn", text: `不支持的语言：${String(localeWanted)}` });
      return;
    }
    const unsupported = keys.filter((key) => key !== "locale");
    if (unsupported.length > 0) {
      send({
        type: "notice",
        level: "warn",
        text: `该设置没有后端：${unsupported.join(", ")}`,
      });
      return;
    }
    if (localeWanted === undefined) {
      // An empty object is not a save: saying "saved" would be a lie.
      send({ type: "notice", level: "warn", text: "没有可保存的设置" });
      return;
    }
    locale = localeWanted;
    send({ type: "locale", locale });
    send(stateEvent());
  },

  getUsage() {
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    if (sessionId !== "") {
      try {
        for (const event of sessions.detail(sessionId).events) {
          if (event.type !== "usage") continue;
          inputTokens += Number(event.payload?.promptTokens) || 0;
          outputTokens += Number(event.payload?.completionTokens) || 0;
          cachedTokens += Number(event.payload?.cachedTokens) || 0;
        }
      } catch {
        // An unreadable session reports zeros rather than a made-up total.
      }
    }
    send({
      type: "usage_summary",
      days: 0,
      summary: { inputTokens, outputTokens, cachedTokens },
    });
  },

  getSetupChecklist() {
    const checks = [
      {
        label: "providers.json",
        detail: providersPath,
        ok: Object.keys(providers).length > 0,
      },
      {
        label: "模型引用",
        detail: modelRef === "" ? "没有可用模型" : modelRef,
        ok: modelRef !== "",
      },
    ];
    send({ type: "setup_checklist", checks });
  },

  /**
   * The slash commands this form can actually run.
   *
   * The three builtins have a real handler here: `/clear` maps to
   * `newSession`, `/context` is answered by the renderer from the kernel's own
   * measurement, and `/compact` runs the kernel's compaction. A verb with no
   * route behind it would be a menu row that fails on click (R3), so the
   * builtin list is short on purpose.
   *
   * Saved skills follow as `source: "skill"` rows. They are read from disk on
   * every call — the files are hand-editable, and a remembered list would
   * answer a question about a folder nobody re-read.
   */
  listCommands() {
    send({ type: "commands", commands: commandCatalogue() });
  },

  /**
   * The whole skill library, for the settings page.
   *
   * A kernel without the store is answered, not ignored: a warn notice names
   * the fix and the empty `skills` event releases the renderer's pending
   * request, which would otherwise wait for a library that cannot arrive.
   */
  getSkills() {
    const snapshot = readSkillsSnapshot();
    if (snapshot === undefined) {
      skillNotice(SKILLS_MISSING);
      send({ type: "skills", skills: [], problems: [] });
      return;
    }
    send({ type: "skills", ...snapshot });
  },

  /**
   * What the hooks configuration says, for `/hook`.
   *
   * A read-only answer to a read-only question: it reports what the *next* run
   * would load, and never changes what the current process does. The payload's
   * `reload` only chooses the wording of the answer — whether the list was
   * re-read is a fact the answer has to be able to state, and the renderer must
   * not infer it. The read itself happens on every call either way: the file is
   * hand-editable, so a remembered list describes a file nobody re-read.
   *
   * `hooksView` owns the two outcomes (configured vs unreadable) and the
   * `includeProject: false` decision; this handler only chooses which event to
   * send. A kernel with no reader is answered, not ignored: the warn names the
   * fix and an `error`-shaped `hooks` event releases the renderer's pending
   * request — an empty list would claim "nothing is configured" about a build
   * that cannot look (R3).
   */
  getHooks(payload = {}) {
    const reload = payload.reload === true;
    const snapshot = hooksView({ module: kernel.hooks, home: harnessHome, workdir: cwd });
    if (snapshot === undefined) {
      send({ type: "notice", level: "warn", text: HOOKS_MISSING });
      send({
        type: "hooks",
        reload,
        error: { code: "module_missing", message: HOOKS_MISSING },
        ...hooksDefaultPaths(harnessHome, cwd),
      });
      return;
    }
    send({ type: "hooks", reload, ...snapshot });
  },

  /**
   * Write one skill file, then answer from the disk.
   *
   * The payload is an input, not a record: `writeSkill` validates the name
   * (the file name is the skill's name, so a bad name is a path, not a typo)
   * and decides where the file lands from `scope`. A failed save broadcasts
   * nothing — a `skills` event after a refusal would redraw the page as if the
   * edit had landed, and the next read would silently undo it.
   *
   * On success the library is re-read rather than echoed back from the input:
   * the store normalizes what it writes (front matter order, body trimming),
   * and the page has to show what a later boot would show.
   */
  async saveSkill(payload = {}) {
    const wanted = payload.skill;
    if (typeof wanted !== "object" || wanted === null || Array.isArray(wanted)) {
      skillNotice("技能未保存：缺少 skill 对象");
      return;
    }
    const store = skillStore();
    if (store === undefined || typeof store.writeSkill !== "function") {
      skillNotice(SKILLS_MISSING);
      return;
    }
    // The name is handed over as sent, not trimmed or pre-validated:
    // `SKILL_NAME_PATTERN` belongs to the store, and it is the one rule that
    // decides both the file name and whether `/name` can ever address the
    // skill. A second copy here would be a second opinion the palette does not
    // share; the store's rejection reaches the operator through the `catch`
    // below, worded by the component that owns the constraint.
    try {
      await store.writeSkill(skillsLocation(), {
        name: String(wanted.name ?? ""),
        description: String(wanted.description ?? ""),
        argumentHint: String(wanted.argumentHint ?? ""),
        // Passed through, not coerced. The store rejects an unknown scope with
        // a message naming the two it accepts; mapping `"projct"` to `"user"`
        // here would write the skill into the wrong library and tell nobody.
        scope: wanted.scope,
        body: String(wanted.body ?? ""),
      });
    } catch (error) {
      skillNotice(`技能未保存：${messageOf(error)}`);
      return;
    }
    broadcastSkills();
  },

  /**
   * Delete one skill file.
   *
   * `false` from the store is "nothing was deleted" and is answered as such
   * (R3): the row the operator clicked may have been removed from disk by hand
   * a moment earlier, and a redraw with no notice would look like the delete
   * worked. The name and scope travel back in the notice so the operator knows
   * which of the two libraries was searched — the same skill name may exist in
   * both, and only one of them was asked about.
   */
  async removeSkill(payload = {}) {
    const name = String(payload.name ?? "").trim();
    // Same rule as `saveSkill`: the store owns what a valid scope is, and a
    // coerced default here would search one library while the operator meant
    // the other. `removeSkill` has no "remember the last scope" fallback on
    // purpose — deleting is not a place to guess.
    const scope = payload.scope;
    if (name === "") {
      skillNotice("技能未删除：名称不能为空");
      return;
    }
    const store = skillStore();
    if (store === undefined || typeof store.removeSkill !== "function") {
      skillNotice(SKILLS_MISSING);
      return;
    }
    let removed;
    try {
      removed = await store.removeSkill(skillsLocation(), { name, scope });
    } catch (error) {
      skillNotice(`技能未删除：${messageOf(error)}`);
      return;
    }
    if (removed !== true) {
      const where = scope === "project" ? "项目" : "用户";
      skillNotice(`技能未删除：${where}技能里没有 ${name}（可能已被删除）`);
      return;
    }
    broadcastSkills();
  },

  /**
   * One directory's children for the file tree.
   *
   * `listDirectory` is the kernel's own boundary check — it refuses anything
   * outside the registered workspace and the sessions root — so this handler
   * does not re-implement containment. `path` defaults to the workspace
   * because the renderer sends `"."` from the boot call and from the pane
   * opening, and both mean "the folder I am working in".
   */
  async getTree(payload = {}) {
    // No workspace, nothing to list. Falling back to the process's own
    // directory would answer with the install directory's contents — the same
    // phantom-folder problem, one layer down. Answer the truth instead.
    if (cwd === "") {
      send({ type: "tree", nodes: [] });
      return;
    }
    const raw =
      typeof payload.path === "string" && payload.path.trim() !== "" ? payload.path : cwd;
    // A relative path is taken against the workspace, not the host process's
    // own directory: the renderer sends `"."` and means "the folder I am
    // working in". Resolving here also keeps the boundary check meaningful.
    const requested = path.resolve(cwd, raw);
    await settleRoot();
    const list = kernel.filesApi?.listDirectory;
    if (typeof list !== "function") {
      // A `dist/` built before the file API landed. Say so instead of drawing
      // an empty folder, and release the renderer's pending tree target.
      send({
        type: "notice",
        level: "warn",
        text: "文件树不可用：内核未导出 listDirectory，请重新执行 npm run build",
      });
      send({ type: "tree", nodes: [] });
      return;
    }
    let listing;
    try {
      listing = await list(harnessHome, requested);
    } catch (error) {
      // R3: an unreadable or out-of-bounds directory says why. The empty
      // `tree` is the renderer's release signal, not a claim that the folder
      // is empty — `pendingTreeTarget` would otherwise wait forever.
      send({ type: "notice", level: "warn", text: `目录读取失败：${messageOf(error)}` });
      send({ type: "tree", nodes: [] });
      return;
    }
    const entries = Array.isArray(listing?.entries) ? listing.entries : [];
    send({
      type: "tree",
      nodes: entries.map((entry) => ({
        name: entry.name,
        path: entry.path,
        type: entry.type,
      })),
      truncated: listing?.truncated === true,
    });
  },

  /**
   * File-name matches for the composer's `@` popup.
   *
   * The kernel owns both the walk and the boundary (`searchFilesByName` uses
   * the same `resolveReadableDirectory` as `getTree`), so the desktop and
   * browser forms answer from the same rules. The root is the host's current
   * workspace — the same `cwd` the topbar shows and the next session runs in.
   *
   * Every failure still answers with a `file_matches` carrying the query: the
   * renderer only releases the popup on that event, so staying silent would
   * leave it waiting forever. A refusal says why in a `notice` (R3); a truncation
   * rides along as `truncated` because "not all matches" is not "no matches".
   *
   * `files` entries are `{path, kind?}`: since D-184 ① the kernel searches
   * directories as well as files, and both are usable `@` targets. The `kind`
   * travels down because the popup draws a folder differently (a trailing `/`)
   * — dropping it here made the kernel's `kind` a field with no reader.
   */
  async searchFiles(payload = {}) {
    const query = typeof payload.query === "string" ? payload.query : "";
    // A keystroke-driven command must not wait on a registration that the boot
    // handshake has not finished yet; a failed one is reported by the search.
    await settleRoot();
    const search = kernel.filesApi?.searchFilesByName;
    if (typeof search !== "function") {
      // A `dist/` built before the search landed. Warn once per process: the
      // popup asks on every keystroke, and one notice per character would bury
      // the transcript. The empty answer still releases the popup — and it
      // says *why* it is empty on every answer, so a missed notice does not
      // turn into "this project has no matching file" (D-184 ②).
      if (!searchUnavailableWarned) {
        searchUnavailableWarned = true;
        send({
          type: "notice",
          level: "warn",
          text: "文件搜索不可用：内核未导出 searchFilesByName，请先执行 npm run build",
        });
      }
      send({
        type: "file_matches",
        query,
        files: [],
        truncated: false,
        scanned: 0,
        unavailable: true,
      });
      return;
    }
    if (cwd === "") {
      // No workspace open: there is no folder to search. Not an error.
      send({ type: "file_matches", query, files: [], truncated: false, scanned: 0 });
      return;
    }
    let result;
    try {
      result = await search(harnessHome, cwd, query);
    } catch (error) {
      send({ type: "notice", level: "warn", text: `文件搜索失败：${messageOf(error)}` });
      send({ type: "file_matches", query, files: [], truncated: false, scanned: 0 });
      return;
    }
    const files = Array.isArray(result?.files) ? result.files : [];
    send({
      type: "file_matches",
      query,
      // `kind` 一起送下去：内核已经知道条目是文件还是目录（D-184 ①），
      // 只传 path 会让这个字段变成「产出了却没人读」。弹窗用它给目录画
      // 尾随的 `/`——两种条目都是合法的 `@` 目标，但看起来不是一回事。
      files: files.map((file) => ({
        path: file.path,
        ...(file.kind === "dir" ? { kind: "dir" } : {}),
      })),
      // 两种截断对弹窗是同一件事：列表不是全部。
      truncated: result?.truncated === true || result?.scanTruncated === true,
      scanned: typeof result?.scanned === "number" ? result.scanned : 0,
    });
  },

  /**
   * Search saved conversations by what the sidebar shows.
   *
   * Matching the UUID alone made this useless: session ids are generated, so a
   * title the user remembers could never match. Title, workdir and id are all
   * searched, and the reply uses the same row shape as `sessions` so the
   * renderer can draw results with the component it already has.
   */
  searchSessions(payload) {
    const query = String(payload.query ?? "").trim().toLowerCase();
    // The same archive rule the list uses: a session hidden from the sidebar
    // must not reappear as a search hit for a word in its title.
    const rows =
      payload.includeArchived === true
        ? sessions.list()
        : sessions.list().filter((entry) => entry.archived !== true);
    const matches =
      query === ""
        ? []
        : rows.filter((entry) => {
            const title = titleFor(entry);
            return (
              entry.id.toLowerCase().includes(query)
              || (title !== "" && title.toLowerCase().includes(query))
              || String(entry.workdir ?? "").toLowerCase().includes(query)
            );
          });
    const event = kernel.protocol.sessionsEvent(
      matches.map((entry) => ({ ...entry, title: titleFor(entry) })),
    );
    event.query = query;
    send({ ...event, type: "session_matches" });
  },

  shutdown() {
    stopFollow();
    stopBackgroundPump();
    serialBridge.stopMailbox();
    void serialBridge.closeAll();
    // Detached builds must not survive the window that started them: they are
    // `unref`-ed on purpose (so a finished one cannot hold the process open),
    // which also means nothing else will reap a running one. The kernel sends
    // the kill signal; it cannot confirm death from a shutdown path, and the
    // notice says exactly that rather than claiming they exited.
    const signalled = kernel.background?.killAllBackgroundJobs?.() ?? 0;
    if (signalled > 0) {
      send({
        type: "notice",
        level: "dim",
        text: `已终止 ${signalled} 个后台作业（仅发出终止信号，未能确认退出）`,
      });
    }
    // Same rule, same honesty for subagents: they run inside this process, so
    // an exit ends them — but `killAllSubagents` only aborts, and it produces
    // no completion notice (the job table is dropped). Claiming they "were
    // stopped" would be claiming something this path cannot observe.
    kernel.subagent?.killAllSubagents?.();
    void runner?.close().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  },

  // -------------------------------------------------------------------------
  // Serial monitor. The renderer's pane has been waiting on these since it
  // was written (D-166); the bridge owns the port through a PowerShell pump,
  // and the agent reads the same ring through the embed_serial MCP tool —
  // the port is exclusive, the data is shared.
  // -------------------------------------------------------------------------
  async serialOpen({ port, baud, encoding, dataBits, stopBits, parity }) {
    const baudNum = Number(baud) || 115200;
    const result = await serialBridge.open(String(port ?? ""), baudNum, { encoding, dataBits, stopBits, parity });
    if (!result.ok) {
      // The requested settings ride along so the pane can show what was asked
      // for when the open is refused; there is no effective value yet.
      send({ type: "serial_state", open: false, port: String(port ?? ""), baud: baudNum, dataBits, stopBits, parity, error: result.error });
      return;
    }
    send({ type: "serial_snapshot", ...result.snapshot });
  },

  async serialClose() {
    const ports = serialBridge.openPorts;
    await Promise.all(ports.map((port) => serialBridge.close(port)));
    if (ports.length === 0) {
      // Nothing was open; the renderer's toggle still wants the state back.
      send({ type: "serial_state", open: false });
    }
  },

  serialStatus(payload = {}) {
    // The payload may name the port; only fall back to the first open one
    // when it does not — with two ports (agent opened the second) [0] could
    // be the wrong target.
    const port = payload.port ?? serialBridge.openPorts[0];
    if (port === undefined) {
      send({ type: "serial_state", open: false });
      return;
    }
    const session = serialBridge.sessionOf(port);
    // The snapshot must carry the ring tail: an empty `lines` here wiped the
    // pane's transcript every time the user switched tabs and back.
    const tail = serialBridge.ringTail(port, 500);
    send({
      type: "serial_snapshot",
      open: true,
      port,
      baud: session.baud,
      dataBits: session.line.dataBits,
      stopBits: session.line.stopBits,
      parity: session.line.parity,
      encoding: session.encoding,
      lines: tail?.lines ?? [],
      dropped: session.dropped,
    });
  },

  serialClear(payload = {}) {
    const port = payload.port ?? serialBridge.openPorts[0];
    if (port !== undefined) {
      const session = serialBridge.sessionOf(port);
      session.ring.length = 0;
      session.dropped = 0;
    }
    send({ type: "serial_cleared" });
  },

  serialWrite(payload) {
    const { data, hex } = payload;
    const port = payload.port ?? serialBridge.openPorts[0];
    if (port === undefined || typeof data !== "string" || data === "") {
      send({ type: "notice", level: "warn", text: "serialWrite：无已打开的串口或数据为空" });
      return;
    }
    if (!serialBridge.write(port, data, { hex: hex === true })) {
      send({ type: "notice", level: "warn", text: `serialWrite：${port} 写入失败` });
    }
  },

  /** Manual modem-line control (DTR/RTS): the board-reset gesture. */
  serialLine(payload) {
    const { line, value } = payload;
    const port = payload.port ?? serialBridge.openPorts[0];
    if (port === undefined) {
      send({ type: "notice", level: "warn", text: "serialLine：无已打开的串口" });
      return;
    }
    if (!serialBridge.setLine(port, line, value === true)) {
      send({ type: "notice", level: "warn", text: `serialLine：${port} ${line} 设置失败` });
    }
  },

  /** Runtime baud change without dropping the line. */
  serialBaud(payload) {
    const { baud } = payload;
    const port = payload.port ?? serialBridge.openPorts[0];
    if (port === undefined) {
      send({ type: "notice", level: "warn", text: "serialBaud：无已打开的串口" });
      return;
    }
    if (!serialBridge.setBaud(port, baud)) {
      send({ type: "notice", level: "warn", text: "serialBaud：波特率无效（300–4000000）" });
    }
  },

  /**
   * Runtime line-settings change (data bits / stop bits / parity). The port is
   * re-opened — `serialport` cannot change these in place — while the session
   * (ring, encoding, counters) stays. The bridge emits the `serial_state`
   * that carries the outcome, so a success or a failure is never silent.
   */
  serialLineParams(payload) {
    const { dataBits, stopBits, parity } = payload;
    const port = payload.port ?? serialBridge.openPorts[0];
    if (port === undefined) {
      send({ type: "notice", level: "warn", text: "serialLineParams：无已打开的串口" });
      return;
    }
    void serialBridge
      .setLineParams(port, { dataBits, stopBits, parity })
      .then((ok) => {
        if (!ok) {
          send({
            type: "notice",
            level: "warn",
            text: `serialLineParams：${port} 参数无效或不支持（数据位 5/6/7/8、停止位 1/1.5/2、校验 none/even/odd/mark/space）`,
          });
        }
      })
      .catch(() => undefined);
  },

  /** Runtime text-codec change (utf-8 / gbk) without dropping the line. */
  serialEncoding({ encoding }) {
    const port = serialBridge.openPorts[0];
    if (port === undefined) {
      send({ type: "notice", level: "warn", text: "serialEncoding：无已打开的串口" });
      return;
    }
    if (!serialBridge.setEncoding(port, encoding)) {
      send({ type: "notice", level: "warn", text: "serialEncoding：编码切换失败" });
    }
  },

  /**
   * The serial monitor's port list. The Board pane's `board_state.ports` used
   * to be a second source for the same dropdown; it is gone (2026-10-26), so
   * this enumeration is the only one and therefore the authoritative one.
   */
  async listSerialPorts() {
    const ports = await listSerialPorts();
    send({ type: "serial_ports", ports });
  },

  // ---- 工具链包 -------------------------------------------------------------
  // 消息形状以 settings.js 已消费的 case 分支为准（A 的 host.js 协议已漂移，
  // 不作反推依据）。安装是分钟级操作：进度边跑边发，handler 不把 promise
  // 交还命令队列，否则下载期间整个宿主不再响应任何命令。

  /**
   * 已装 pack + 磁盘占用 + 本机探测 + 工具链元数据表，合成一条 `packs`
   * 消息——渲染器打开这一页要问的三个问题（有什么、装了什么、还能装
   * 什么）在同一次回答里到齐，语言切换时也只重放这一个来源。
   */
  async getPacks() {
    const packs = await packsModule();
    if (!packs) {
      send({ type: "notice", level: "warn", text: "工具链包不可用：内核未编译，请先 npm run build" });
      send({ type: "packs", root: "", freeBytes: null, totalBytes: 0, detected: null, toolchains: [], packs: [] });
      return;
    }
    try {
      const summary = packs.registry.packsSummary();
      // 探测是尽力而为：注册表读不了或 dist-mcp 缺失时 pack 列表照样
      // 发——那一半的答案不依赖探测成功。
      let detected = null;
      try {
        detected = await detectToolchainsForPacks(packs.registry);
      } catch {
        /* detection is optional; the pack list is still worth showing */
      }
      // 元数据表随消息一起发：渲染器读不了 TS 模块，而 label/purpose 本来
      // 就是答案的一部分，不是装饰。
      let toolchains = [];
      try {
        const keil = await keilToolchainModule();
        if (keil?.toolchain?.TOOLCHAIN_INFO) {
          toolchains = Object.entries(keil.toolchain.TOOLCHAIN_INFO).map(([kind, info]) => ({ kind, ...info }));
        }
      } catch {
        /* 表拿不到时探测区留空，页面其余部分照常 */
      }
      send({
        type: "packs",
        root: summary.root,
        freeBytes: summary.freeBytes,
        totalBytes: summary.totalBytes,
        detected,
        toolchains,
        packs: summary.packs.map((pack) => ({
          manifest: {
            id: pack.manifest.id,
            name: pack.manifest.name,
            version: pack.manifest.version,
            provides: pack.manifest.provides,
            license: pack.manifest.license,
          },
          bytes: pack.bytes,
          status: pack.status,
          problem: pack.problem,
        })),
      });
    } catch (error) {
      send({ type: "notice", level: "warn", text: `toolchain packs: ${messageOf(error)}` });
    }
  },

  async getPackCatalog() {
    const packs = await packsModule();
    if (!packs) {
      send({ type: "notice", level: "warn", text: "工具链目录不可用：内核未编译，请先 npm run build" });
      return;
    }
    try {
      // includeUnverified：目录里没填哈希的条目也列出来，但标成不可安装 ——
      // 静默隐藏会让用户以为"没有这个工具链"，而不是"还没准备好"。
      send({
        type: "pack_catalog",
        entries: packs.catalog.catalogFor(undefined, undefined, { includeUnverified: true }).map((entry) => ({
          id: entry.id,
          name: entry.name,
          version: entry.version,
          downloadBytes: entry.downloadBytes,
          provides: entry.provides,
          installable: packs.catalog.isInstallable(entry),
        })),
      });
    } catch (error) {
      send({ type: "notice", level: "warn", text: `toolchain catalog: ${messageOf(error)}` });
    }
  },

  /**
   * 安装目录里的一个 pack。handler 立即返回：进度走 `pack_progress` 事件，
   * 结束走 `pack_installed` / `pack_error`，命令循环全程可响应。
   */
  async installPack(payload = {}) {
    const packs = await packsModule();
    if (!packs) {
      send({ type: "pack_error", id: payload.id ?? null, message: "工具链包不可用：内核未编译，请先 npm run build" });
      return;
    }
    const entry = packs.catalog
      .catalogFor(undefined, undefined, { includeUnverified: true })
      .find((item) => item.id === payload.id);
    if (!entry) {
      send({ type: "pack_error", id: payload.id ?? null, message: "no such pack in the catalog" });
      return;
    }
    if (!packs.catalog.isInstallable(entry)) {
      send({ type: "pack_error", id: entry.id, message: "this pack has not been checksummed yet and cannot be installed" });
      return;
    }
    if (packInstallRunning) {
      // 本窗口的自守卫；跨窗口/CLI 由根目录的 .lock 文件把守。
      send({ type: "pack_error", id: entry.id, message: "另一个包安装正在进行中，请等它结束再试" });
      return;
    }
    packAbort?.abort();
    packAbort = new AbortController();
    const controller = packAbort;
    packInstallRunning = true;
    packs.install
      .installPack(packs.catalog.toInstallEntry(entry), {
        signal: controller.signal,
        onProgress: (progress) => send({ type: "pack_progress", ...progress }),
      })
      .then(() => {
        resetToolchainDetection();
        send({ type: "pack_installed", id: entry.id });
        // 装完之后列表与探测都变了：重发整份而不是就地补一条。
        void handlers.getPacks();
      })
      .catch((error) => {
        send({ type: "pack_error", id: entry.id, message: messageOf(error) });
      })
      .finally(() => {
        packInstallRunning = false;
        if (packAbort === controller) packAbort = null;
      });
  },

  /**
   * 离线安装：用户手上是别人拷过来的 pack.json + 压缩包，机器连不上下载
   * 站。同一个事务、同一套成员检查、同一个校验——只是字节从本地来。
   */
  async installFromManifest(payload = {}) {
    const packs = await packsModule();
    if (!packs) {
      send({ type: "pack_error", id: null, message: "工具链包不可用：内核未编译，请先 npm run build" });
      return;
    }
    if (typeof payload.path !== "string" || payload.path === "") {
      send({ type: "pack_error", id: null, message: "离线安装需要 pack.json 的路径" });
      return;
    }
    if (packInstallRunning) {
      send({ type: "pack_error", id: null, message: "另一个包安装正在进行中，请等它结束再试" });
      return;
    }
    packAbort?.abort();
    packAbort = new AbortController();
    const controller = packAbort;
    packInstallRunning = true;
    packs.install
      .installFromManifest(payload.path, {
        signal: controller.signal,
        localFiles: Array.isArray(payload.files) && payload.files.length > 0 ? payload.files : undefined,
        onProgress: (progress) => send({ type: "pack_progress", ...progress }),
      })
      .then((manifest) => {
        resetToolchainDetection();
        send({ type: "pack_installed", id: manifest.id });
        void handlers.getPacks();
      })
      .catch((error) => {
        send({ type: "pack_error", id: null, message: messageOf(error) });
      })
      .finally(() => {
        packInstallRunning = false;
        if (packAbort === controller) packAbort = null;
      });
  },

  /**
   * 卸载。armed 两段式确认在渲染器（settings.js），到达这里的已是确认
   * 过的请求；pack 先改名出 `packs/` 再删除，失败也只是不可见而非半卸载。
   */
  async removePack(payload = {}) {
    const packs = await packsModule();
    if (!packs) {
      send({ type: "pack_error", id: payload.id ?? null, message: "工具链包不可用：内核未编译，请先 npm run build" });
      return;
    }
    try {
      await packs.registry.removePack(payload.id);
      resetToolchainDetection();
      // `packs` 事件本身就是刷新信号：渲染器收到即整页重渲染。
      void handlers.getPacks();
    } catch (error) {
      send({ type: "pack_error", id: payload.id ?? null, message: messageOf(error) });
    }
  },

  /** 校验一个已装的 pack（浅检查 + 可执行文件应答）。 */
  async verifyPack(payload = {}) {
    const packs = await packsModule();
    if (!packs) {
      send({ type: "pack_error", id: payload.id ?? null, message: "工具链包不可用：内核未编译，请先 npm run build" });
      return;
    }
    packs.registry
      .verifyPack(payload.id, { onProgress: (progress) => send({ type: "pack_progress", ...progress }) })
      .then((result) => {
        send({ type: "pack_verified", id: payload.id, ok: result.ok, problems: result.problems });
      })
      .catch((error) => send({ type: "pack_error", id: payload.id ?? null, message: messageOf(error) }));
  },

  /** 清理中断遗留的事务目录与 trash（只删本应用创建且已过期的）。 */
  async prunePacks() {
    const packs = await packsModule();
    if (!packs) {
      send({ type: "notice", level: "warn", text: "工具链包不可用：内核未编译，请先 npm run build" });
      return;
    }
    try {
      const result = await packs.registry.pruneTmp();
      send({ type: "pack_pruned", removed: result.removed.length, bytes: result.bytes });
      void handlers.getPacks();
    } catch (error) {
      send({ type: "notice", level: "warn", text: `prunePacks 失败：${messageOf(error)}` });
    }
  },
};

// ---------------------------------------------------------------------------
// NDJSON loop
// ---------------------------------------------------------------------------

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

/**
 * Run one command and report its failure.
 *
 * `undefined` for a handler that answered synchronously, a promise otherwise;
 * the queue below awaits it either way.
 */
function runCommand(payload) {
  try {
    const result = handlers[payload.cmd](payload);
    if (result instanceof Promise) {
      return result.catch((error) => {
        send({
          type: "error",
          message: `${payload.cmd} 失败：${error instanceof Error ? error.message : String(error)}`,
        });
      });
    }
  } catch (error) {
    send({
      type: "error",
      message: `${payload.cmd} 失败：${error instanceof Error ? error.message : String(error)}`,
    });
  }
  return undefined;
}

/**
 * Commands run one at a time, in arrival order.
 *
 * `loadSession` and `sleep`-less sequences like `loadSession` → `exportSession`
 * are two writes from the same click; running them concurrently let the
 * export read `sessionId` before the load had set it and answer "nothing to
 * export" for a session the user was looking at.
 */
let commandQueue = Promise.resolve();

rl.on("line", (line) => {
  const text = line.trim();
  if (text === "") return;
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    send({ type: "notice", level: "warn", text: "宿主收到无法解析的指令" });
    return;
  }
  if (typeof payload !== "object" || payload === null || typeof payload.cmd !== "string") {
    send({ type: "notice", level: "warn", text: "宿主收到的指令缺少 cmd" });
    return;
  }
  const handler = handlers[payload.cmd];
  if (handler === undefined) {
    send({
      type: "notice",
      level: "warn",
      text: `桌面宿主暂不支持该命令：${payload.cmd}`,
    });
    return;
  }
  commandQueue = commandQueue.then(() => runCommand(payload));
});

rl.on("close", () => {
  stopFollow();
  stopBackgroundPump();
  // stdin 断开意味着主进程不再回话：串口必须在这里释放，否则这个 host
  // 若因任何原因多活一会儿（例如退出竞态），COM 口就跟着被攥住。
  serialBridge.stopMailbox();
  void serialBridge.closeAll();
  kernel.background?.killAllBackgroundJobs?.();
  // stdin went away, so nothing is left to report a subagent's result to. Same
  // posture as the background jobs above: abort, do not claim they exited.
  kernel.subagent?.killAllSubagents?.();
  void runner?.close().finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
});

// 窗口全部关掉后 Electron 会走 quit；就算 shutdown 命令因竞态没送到，
// 这里是最后一道闸：进程退出前释放串口，不留孤儿占着 COM 口。
for (const signal of ["exit", "SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    try {
      serialBridge.stopMailbox();
      void serialBridge.closeAll();
    } catch {
      /* 退出路径：清理失败也不能拦住退出 */
    }
  });
}

process.on("uncaughtException", (error) => {
  send({ type: "error", message: `宿主异常：${error.message}` });
  process.exit(1);
});
