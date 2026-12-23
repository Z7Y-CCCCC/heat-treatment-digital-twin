<div align="center">

**English** · [简体中文](./README.zh-CN.md) · [Русский](./README.ru.md) · [日本語](./README.ja.md)

<img src="./docs/assets/readme/factory-overview.webp" alt="Heat Treatment Digital Twin — Unity Factory Overview" width="900" />

# Heat Treatment Digital Twin

**Bring workshop layout, 3D equipment models, and real-time telemetry onto one unified display**

[![Platform](https://img.shields.io/badge/Platform-Windows%2010%20%2F%2011%20x64-0ea5e9)](#quick-start)
[![Engine](https://img.shields.io/badge/3D%20Engine-Unity%202022.3%20URP-111827?logo=unity&logoColor=white)](#system-architecture)
[![Stack](https://img.shields.io/badge/Stack-Electron%20%7C%20Vue%203%20%7C%20Node.js%20%7C%20.NET%208-2563eb)](#development--repository-layout)
[![Read-Only PLC](https://img.shields.io/badge/Read--Only%20PLC-S7%20%7C%20Modbus%20TCP%20%7C%20OPC%20UA-10b981)](#capabilities)
[![Gallery](https://img.shields.io/badge/Verified%20Screenshots-49%20Views-6366f1)](#screenshot-highlights)

[Capabilities](#capabilities) · [Screenshots](#screenshot-highlights) · [Architecture](#system-architecture) · [Quick start](#quick-start) · [Deployment](#deployment--delivery) · [Development](#development--repository-layout)

</div>

---

## Introduction

A Windows digital twin and SCADA/HMI configuration platform built for industrial heat-treatment workshops. Operators drill down from enterprise map → factory → workshop → line → individual furnace/equipment to inspect door positions, transfer carts, shell X-ray transparency, exploded disassembly views, temperature trends, offline states, and alarms in one coherent view. Engineers author workshop layouts, import GLB models, map tags, and publish screens in the admin workbench without interrupting the live display.

> [!IMPORTANT]
> **Strict operational boundary**: This platform is for visualization, monitoring, and screen authoring only. **It is strictly read-only—it never writes values back to a PLC and never replaces PLC control or safety interlocks.** Fresh installations contain zero live plant projects or credentials, and upgrades preserve existing customer data.

## Capabilities

| Module | What it does |
| --- | --- |
| **3D Workshop & Equipment Inspection** | Drill down across factory, workshop, line, and equipment views; toggle solid, shell X-ray, exploded disassembly, and key-part focus based on imported models. |
| **Workshop Layout & Asset Reuse** | Arrange lines and machines on a shared 2D/3D canvas, align loading ports, and reuse GLB models, motion packages, and disassembly layouts across identical machine types. |
| **Telemetry-Driven Motion Linkage** | Bind live tags to furnace doors, transfer carts, and fans. End-stop limit switches confirm endpoints strictly—conflicting, stale, or invalid signals never guess physical position. |
| **Real-Time Data & Alarms** | Read-only collector plugin for Siemens S7, Modbus TCP, and OPC UA, plus external HTTP APIs, databases, and files in Data Center; supports trends, alarms, and rule-based voice announcements. |
| **Screen Designer & Publishing** | Compose charts, KPI cards, and equipment widgets bound to live tags or datasets; drafts remain isolated from published live screens. |
| **Field Operations & Backup** | Deploy display and collection together or independently; includes a standalone WinForms Collector Center, local/full-site disaster-recovery backups, and offline licensing. |

## Screenshot highlights

All **49 verified real screenshots** (captured from current source and isolated demo projects without field credentials) are browsable by menu group in the [full Chinese gallery](./README.zh-CN.md#界面图集). Key views:

<table>
  <tr>
    <td align="center" width="50%">
      <img src="./docs/assets/readme/group-map.webp" alt="Enterprise Site Map" width="100%" /><br />
      <sub>Enterprise Map & Field Operations</sub>
    </td>
    <td align="center" width="50%">
      <img src="./docs/assets/readme/device-exploded.webp" alt="Unity Exploded Equipment View" width="100%" /><br />
      <sub>Unity 3D: Exploded Disassembly & Shell X-Ray</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="./docs/assets/readme/workshop-plan.webp" alt="Workshop Top-Down Layout Canvas" width="100%" /><br />
      <sub>Workshop Layout & Line Arrangement Canvas</sub>
    </td>
    <td align="center" width="50%">
      <img src="./docs/assets/readme/dashboard-designer.png" alt="Screen Designer" width="100%" /><br />
      <sub>Dashboard Designer (Draft / Publish Isolation)</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="./docs/assets/readme/point-monitor.webp" alt="Real-time Point Monitor" width="100%" /><br />
      <sub>Data Center: Live Tag Monitor & Quality</sub>
    </td>
    <td align="center" width="50%">
      <img src="./docs/assets/readme/collector-status.webp" alt="Standalone Collector Center" width="100%" /><br />
      <sub>Standalone WinForms Collector Operations Center</sub>
    </td>
  </tr>
</table>

<p align="center">
  <img src="./backend/assets/models/cad_general_20261103_v1/七套设备总览.png" alt="CAD Equipment Model Overview" width="84%" /><br />
  <sub>Reference CAD equipment overview (project-imported separately; not bundled in blank installers)</sub>
</p>

## System architecture

```mermaid
flowchart TB
    PLC["Field PLC · S7 / Modbus TCP / OPC UA"] -->|Read-only polling| Worker["Optional Collector Plugin · Isolated Process"]
    Worker -->|Private IPC · Value, Quality & Timestamp| API["Node.js Admin API & Real-Time Server"]
    External["External APIs · Databases · Files"] -->|Read-only ingest| API
    API <-->|Configs, Releases & History| DB[("Persistent Database")]
    API -->|Runtime Config & Telemetry| Runtime["Unity 3D Scene + WebView2 Overlay"]
    API <-->|Authenticated Authoring & Publishing| Admin["Vue 3 Admin Workbench"]
```

- **Display layer**: Electron coordinates desktop lifecycle; Unity 2022.3 LTS / URP renders the 3D factory and equipment motion; .NET 8 / WebView2 hosts overlays and the admin UI (Three.js is used only for admin previews).
- **Data layer**: Express serves configuration APIs and WebSockets stream telemetry. When installed, the collector service runs in an isolated process—closing the display or Collector Center does not stop background collection.
- **Storage layer**: Windows installers manage a private MySQL instance; source development supports isolated SQLite explicitly.

## Quick start

### Option 1: Try via Windows Installer

Download a verified release from [GitHub Releases](https://github.com/Z7Y-CCCCC/heat-treatment-digital-twin/releases) (Windows 10 1809+ or Windows 11, x64). Without a PLC, pick **Display-Only** mode, connect read-only data sources, or enable demo simulation explicitly. Complete [offline activation](./docs/离线激活与厂商签发.md) and local account creation on first launch (no default password exists).

### Option 2: Run the Admin Workbench from Source (Isolated SQLite)

Requires **Git** and **Node.js 22 LTS** (`>= 22.12.0`). In a fresh PowerShell session:

```powershell
git clone https://github.com/Z7Y-CCCCC/heat-treatment-digital-twin.git
cd heat-treatment-digital-twin
npm --prefix backend ci
npm --prefix frontend ci
npm --prefix frontend run build

$devRoot = Join-Path (Get-Location) 'output/readme-dev'
$env:DB_TYPE = 'sqlite'
$env:APP_DATA_DIR = Join-Path $devRoot 'data'
$env:SQLITE_FILE = Join-Path $env:APP_DATA_DIR 'factory.db'
$env:UPLOADS_DIR = Join-Path $devRoot 'uploads'
$env:APP_EMPTY_INSTALL = '1'
$env:HOST = '127.0.0.1'
$env:PORT = '3101'
npm --prefix backend start
```

Open `http://127.0.0.1:3101/admin` to create a local test account and demo factory (`http://127.0.0.1:3101/api/health` checks backend readiness). To run the full Unity + WebView2 3D display locally, follow [`docs/开发交接与仓库约定.md`](./docs/开发交接与仓库约定.md) and [`启动说明.md`](./启动说明.md).

## Deployment & delivery

| Mode | Scenario | Data source |
| --- | --- | --- |
| **Display-only** | Showroom displays or upstream APIs | Read-only APIs/DBs or explicit demo simulation; no local PLC service registered. |
| **Display + Local Collector** | Single Windows host reads PLC & displays 3D | Optional collector plugin running as a Windows service. |
| **Standalone Collector** | Dedicated industrial PC separated from display | Collector plugin only (no Unity/Electron); display connects over explicit service config. |

Field rollout flow: **Activate & set admin account → Create factory or import bundle → Import models & motion packs → Configure sources & tags → Bind widgets, preview & publish → Configure backup & field acceptance.**

## Development & repository layout

| Path | Responsibility |
| --- | --- |
| [`unity-client/`](./unity-client/) | Unity 2022.3 LTS / URP native 3D display, cameras, models & motion |
| [`native-admin-host/`](./native-admin-host/) | .NET 8 / WebView2 desktop host for overlays & admin windows |
| [`frontend/`](./frontend/) | Vue 3 / Vite admin workbench, dashboard designer, Three.js previews & ECharts |
| [`backend/`](./backend/) | Node.js / Express management API, WebSockets, persistence & authenticated [MCP routes](./backend/routes/mcp.js) |
| [`desktop/`](./desktop/) | Electron desktop coordinator & Windows packaging scripts |
| [`collector-service/`](./collector-service/) · [`collector-center/`](./collector-center/) | Isolated Windows collection service & WinForms Collector Operations Center |
| [`shared/`](./shared/) · [`docs/`](./docs/) | Cross-tier contracts, engineering specs & acceptance audit docs |

Before packaging or modifying factory templates, read [`AGENTS.md`](./AGENTS.md) and [`打包必看.md`](./打包必看.md). Source verification runs via [`.github/workflows/quality.yml`](./.github/workflows/quality.yml).
