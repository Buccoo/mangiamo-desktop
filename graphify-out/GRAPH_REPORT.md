# Graph Report - mangiamo-desktop  (2026-12-03)

## Corpus Check
- 60 files · ~51,535 words
- Verdict: corpus is large enough that graph structure adds value.
- Unclassified: 9 file(s) not represented in the graph (top: .ttf 3, (none) 2, .ico 1)

## Summary
- 886 nodes · 1491 edges · 60 communities (47 shown, 13 thin omitted)
- Extraction: 99% EXTRACTED · 1% INFERRED · 0% AMBIGUOUS · INFERRED: 17 edges (avg confidence: 0.83)
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `ed5a1ed9`
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- main.ts
- DesktopPrintWorker
- receiptTicket.ts
- kitchenTicket.ts
- release-gate.test.cjs
- ticket-raster.ts
- printDiagnostics.ts
- steps
- printWorker.ts
- build
- printerPaper.ts
- ref_node_assert
- kitchen-layout.test.cjs
- smoke-packaged-app.cjs
- env
- runtime-config.test.cjs
- remoteDeviceCheck.ts
- print-diagnostics.test.cjs
- print-delivery.test.cjs
- printDelivery.ts
- devDependencies
- service-print-protocol.test.cjs
- .discoverNetworkRtDevices
- ref_node_path
- package.json
- scripts
- physical-rt.test.cjs
- verify-packaged-dependencies.cjs
- jobs
- fiscal-copy.test.cjs
- preload.ts
- steps
- print-loop-latency.test.cjs
- compilerOptions
- renderFiscalReceiptTicket
- with
- desktop-update-integration.test.cjs
- build-electron.mjs
- ticket-raster.test.cjs
- desktopVersionGuard.ts
- printer-paper-ipc.test.cjs
- .testRtReceipt
- release
- renderAnnotatedKitchenTicket
- scanWifiNetworks
- Native Windows updater verification — 9 November 2026
- Stato dell'emissione fiscale RT dal desktop
- README.md
- 2026-10-29-packaged-startup-regression.md
- 2026-10-29-startup-print-backlog.md
- 2026-10-29-ticket-layout.md
- RELEASE.md
- release-1.5.51.md
- release-1.5.52.md
- release-1.5.53.md
- release-1.5.54.md
- release-1.5.55.md
- restaurant-print-legibility.md
- opentype.d.ts
- PrintWorkerDeps

## God Nodes (most connected - your core abstractions)
1. `DesktopPrintWorker` - 49 edges
2. `env` - 19 edges
3. `renderKitchenTicketCore()` - 18 edges
4. `PrintDiagnostics` - 18 edges
5. `renderNonFiscalReceiptTicket()` - 18 edges
6. `normalizeError()` - 14 edges
7. `build` - 14 edges
8. `PrintNotSentError` - 13 edges
9. `scripts` - 13 edges
10. `with` - 12 edges

## Surprising Connections (you probably didn't know these)
- `scan()` --calls--> `scanRuntimeDependencies()`  [EXTRACTED]
  tests/packaged-dependencies.test.cjs → scripts/desktop/verify-packaged-dependencies.cjs
- `renderAnnotatedKitchenTicket()` --calls--> `renderKitchenTicketCore()`  [EXTRACTED]
  electron/printWorker.ts → electron/kitchenTicket.ts
- `detectDesktopPrinterPaper()` --calls--> `detectPrinterPaper()`  [EXTRACTED]
  electron/main.ts → electron/printerPaper.ts
- `assertCurrentRun()` --calls--> `PrintNotSentError`  [EXTRACTED]
  electron/printWorker.ts → electron/printDelivery.ts
- `renderFiscalReceiptTicket()` --calls--> `PrintNotSentError`  [EXTRACTED]
  electron/printWorker.ts → electron/printDelivery.ts

## Import Cycles
- None detected.

## Communities (60 total, 13 thin omitted)

### Community 0 - "main.ts"
Cohesion: 0.05
Nodes (60): createDesktopUpdateActions(), UpdateResult, { assertDesktopVersion, recordExpectedDesktopVersion }, checkDesktopUpdaterFeeds(), checkForUpdatesWithFeedFallback(), clearAllSavedAccounts(), configureDesktopUpdaterFeed(), { createDesktopUpdateActions } (+52 more)

### Community 1 - "DesktopPrintWorker"
Cohesion: 0.09
Nodes (20): buildKitchenEscPos(), PrintNotSentError, classifyDiagnosticError(), DesktopPrintWorker, assertCurrentRun(), isMissingRpcError(), isPinSlipJob(), normalizeDepartment() (+12 more)

### Community 2 - "receiptTicket.ts"
Cohesion: 0.07
Nodes (41): AnnotatedLine, EscPosFont, ticketFontMetrics(), TicketRenderMode, TicketTextStyle, centerText(), DEFAULT_RECEIPT_LAYOUT, escapeHtml() (+33 more)

### Community 3 - "kitchenTicket.ts"
Cohesion: 0.09
Nodes (40): consolidateKitchenTicketItems(), DEFAULT_KITCHEN_LAYOUT, escapeHtml(), EscPosSize, formatTimestamp(), groupTicketItemsByDepartment(), KITCHEN_NAME_LANGUAGES, kitchenCategoryKey() (+32 more)

### Community 4 - "release-gate.test.cjs"
Cohesion: 0.05
Nodes (31): platform, name, on, push, workflow_dispatch, permissions, contents, default (+23 more)

### Community 5 - "ticket-raster.ts"
Cohesion: 0.08
Nodes (26): boundsCache, bytesBase64(), chunk(), Command, crcTable, Edge, effectivePointSize(), fillEdges() (+18 more)

### Community 6 - "printDiagnostics.ts"
Cohesion: 0.12
Nodes (16): DiagnosticDetails, DiagnosticEvent, DiagnosticEventType, DiagnosticScope, DiagnosticUploader, Health, integer(), iso() (+8 more)

### Community 7 - "steps"
Cohesion: 0.06
Nodes (31): description, required, type, run, BUILD_RUN_ID, GH_TOKEN, PUBLIC_APP_URL, VERSION (+23 more)

### Community 8 - "printWorker.ts"
Cohesion: 0.07
Nodes (27): buildEscPosPayload(), { buildPreciseTicket }, DiscoverPrinter, DiscoverRtDevice, DISCOVERY_PORTS, FiscalReceiptPrintJobRow, getLinePrintSize(), isBoldLine() (+19 more)

### Community 9 - "build"
Cohesion: 0.07
Nodes (30): build, afterPack, appId, asar, compression, directories, extraResources, files (+22 more)

### Community 10 - "printerPaper.ts"
Cohesion: 0.09
Nodes (18): detectDesktopPrinterPaper(), detectPrinterPaper(), Exchange, exchangeInformation(), finish(), informationText(), parseCustomPrinterPages(), parsePaperInformation() (+10 more)

### Community 11 - "ref_node_assert"
Cohesion: 0.10
Nodes (11): assert, test, assert, test, assert, test, assert, { test } (+3 more)

### Community 12 - "kitchen-layout.test.cjs"
Cohesion: 0.10
Nodes (14): assert, payload, test, assert, raw, test, assert, { createRequire } (+6 more)

### Community 13 - "smoke-packaged-app.cjs"
Cohesion: 0.11
Nodes (15): electron, child, env, crypto, directory, env, executable, fs (+7 more)

### Community 14 - "env"
Cohesion: 0.12
Nodes (17): APPLE_APP_SPECIFIC_PASSWORD, APPLE_ID, APPLE_ID_PASSWORD, APPLE_TEAM_ID, CSC_KEY_PASSWORD, CSC_LINK, GH_TOKEN, MANGIAMO_DESKTOP_ENABLE_AUTO_UPDATE (+9 more)

### Community 15 - "runtime-config.test.cjs"
Cohesion: 0.12
Nodes (11): assert, fs, os, path, { test }, assert, fs, os (+3 more)

### Community 16 - "remoteDeviceCheck.ts"
Cohesion: 0.23
Nodes (14): askTerminalStatus(), settle(), Check, checkPos(), findArpAddress(), findCustom(), frame(), ipv4Value() (+6 more)

### Community 17 - "print-diagnostics.test.cjs"
Cohesion: 0.13
Nodes (8): A, assert, B, fs, os, path, require(), test

### Community 18 - "print-delivery.test.cjs"
Cohesion: 0.14
Nodes (11): actualPrintBytes(), assert, { createRequire }, { EventEmitter }, fs, loadWorkerExports(), operation, os (+3 more)

### Community 19 - "printDelivery.ts"
Cohesion: 0.23
Nodes (7): Acknowledge, deliverPrintJob(), LocalPrintJournal, PrintDeliveryEntry, PrintOperation, PrintQueue, sameOperation()

### Community 20 - "devDependencies"
Cohesion: 0.14
Nodes (14): devDependencies, concurrently@^9.2.1, cross-env@^10.1.0, electron@^40.4.1, electron-builder@^26.7.0, @types/node@^22.16.5, typescript@^5.8.3, wait-on@^9.0.4 (+6 more)

### Community 21 - "service-print-protocol.test.cjs"
Cohesion: 0.18
Nodes (12): assert, { createRequire }, { EventEmitter }, fs, job(), load(), os, path (+4 more)

### Community 22 - ".discoverNetworkRtDevices"
Cohesion: 0.18
Nodes (9): classifyInterfaceConnectionType(), collectLanTargets(), fingerprintRtHttp(), formatRtDeviceLabel(), inferRtBrandByPort(), inferRtBrandFromContent(), normalizeIpv4(), probeTcpPort() (+1 more)

### Community 23 - "ref_node_path"
Cohesion: 0.22
Nodes (9): buildPreciseTicket(), prepareTicketFonts(), raster, isPublicClientKey(), main(), OUTPUT_PATH, parseEnvFile(), readEnvFiles() (+1 more)

### Community 24 - "package.json"
Cohesion: 0.19
Nodes (12): dependencies, electron-updater@^6.7.3, opentype.js@2.0.0, @supabase/supabase-js@^2.94.0, main, name, private, type (+4 more)

### Community 25 - "scripts"
Cohesion: 0.15
Nodes (13): scripts, build:mac, build:mac:arm64, build:mac:unsigned, build:mac:x64, build:ts, build:win, dev (+5 more)

### Community 26 - "physical-rt.test.cjs"
Cohesion: 0.15
Nodes (9): assert, { createRequire }, fs, fsPromises, legacyPayload, os, path, test (+1 more)

### Community 27 - "verify-packaged-dependencies.cjs"
Cohesion: 0.23
Nodes (9): asar, path, scanRuntimeDependencies(), resolve(), visit(), verifyArchive(), assert, scan() (+1 more)

### Community 28 - "jobs"
Cohesion: 0.18
Nodes (11): if, runs-on, if, runs-on, jobs, build-mac, build-windows, update-feed (+3 more)

### Community 29 - "fiscal-copy.test.cjs"
Cohesion: 0.18
Nodes (10): assert, { createRequire }, { execFileSync }, filename, fs, job, moduleFixture, path (+2 more)

### Community 30 - "preload.ts"
Cohesion: 0.20
Nodes (5): PrinterWorkerConfigPayload, rendererGlobal, RendererLikeGlobal, RuntimeConfig, runtimeConfig

### Community 31 - "steps"
Cohesion: 0.38
Nodes (10): steps, steps, steps, id, if, name, run, shell (+2 more)

### Community 32 - "print-loop-latency.test.cjs"
Cohesion: 0.20
Nodes (7): assert, { createRequire }, fs, os, path, test, vm

### Community 33 - "compilerOptions"
Cohesion: 0.20
Nodes (9): compilerOptions, module, moduleResolution, resolveJsonModule, skipLibCheck, strict, target, types (+1 more)

### Community 34 - "renderFiscalReceiptTicket"
Cohesion: 0.31
Nodes (7): formatCurrency(), formatTimestamp(), normalizePaymentMethod(), padRow(), renderFiscalReceiptTicket(), renderNonFiscalReceiptTicket(), wrapText()

### Community 35 - "with"
Cohesion: 0.22
Nodes (9): with, files, generate_release_notes, merge-multiple, name, node-version, path, tag_name (+1 more)

### Community 36 - "desktop-update-integration.test.cjs"
Cohesion: 0.22
Nodes (6): assert, { EventEmitter }, fs, path, test, vm

### Community 37 - "build-electron.mjs"
Cohesion: 0.25
Nodes (5): esbuild@^0.27.3, esbuild, sharedOptions, targets, watchMode

### Community 38 - "ticket-raster.test.cjs"
Cohesion: 0.25
Nodes (5): assert, fs, path, test, zlib

### Community 39 - "desktopVersionGuard.ts"
Cohesion: 0.76
Nodes (6): assertDesktopVersion(), compare(), parts(), read(), recordExpectedDesktopVersion(), write()

### Community 40 - "printer-paper-ipc.test.cjs"
Cohesion: 0.29
Nodes (5): assert, fs, path, test, vm

### Community 41 - ".testRtReceipt"
Cohesion: 0.33
Nodes (5): buildNonFiscalTestXml(), defaultPhysicalPathByBrand(), normalizePhysicalBrand(), sanitizePhysicalPath(), sanitizePhysicalPort()

### Community 42 - "release"
Cohesion: 0.33
Nodes (6): release, version, if, needs, outputs, runs-on

### Community 43 - "renderAnnotatedKitchenTicket"
Cohesion: 0.40
Nodes (5): compactTableLabel(), renderAnnotatedKitchenTicket(), renderPinSlip(), renderTicket(), serviceTicketHeader()

### Community 44 - "scanWifiNetworks"
Cohesion: 0.60
Nodes (5): execAsync, scanWifiNetworks(), scanWifiNetworksLinux(), scanWifiNetworksMac(), scanWifiNetworksWindows()

### Community 45 - "Native Windows updater verification — 9 November 2026"
Cohesion: 0.50
Nodes (3): Existing package and local build requirement, Native Windows updater verification — 9 November 2026, Verification and remaining limits

### Community 46 - "Stato dell'emissione fiscale RT dal desktop"
Cohesion: 0.50
Nodes (3): Documentazione primaria consultata, Requisiti prima di introdurre un adapter RT, Stato dell'emissione fiscale RT dal desktop

## Knowledge Gaps
- **13 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `jobs` connect `jobs` to `release`, `release-gate.test.cjs`?**
  _High betweenness centrality (0.101) - this node is a cross-community bridge._
- **Should `main.ts` be split into smaller, more focused modules?**
  _Cohesion score 0.052429667519181586 - nodes in this community are weakly interconnected._
- **Why does `DesktopPrintWorker` connect `DesktopPrintWorker` to `main.ts`, `printWorker.ts`, `.testRtReceipt`, `printDelivery.ts`, `.discoverNetworkRtDevices`?**
  _High betweenness centrality (0.077) - this node is a cross-community bridge._
- **Should `DesktopPrintWorker` be split into smaller, more focused modules?**
  _Cohesion score 0.09230769230769231 - nodes in this community are weakly interconnected._
- **Why does `build` connect `build` to `package.json`?**
  _High betweenness centrality (0.059) - this node is a cross-community bridge._
- **Should `receiptTicket.ts` be split into smaller, more focused modules?**
  _Cohesion score 0.06956521739130435 - nodes in this community are weakly interconnected._
- **Should `kitchenTicket.ts` be split into smaller, more focused modules?**
  _Cohesion score 0.09390243902439024 - nodes in this community are weakly interconnected._