<div align="center">

[English](./README.md) · [简体中文](./README.zh-CN.md) · [Русский](./README.ru.md) · **日本語**

<img src="./docs/assets/readme/factory-overview.webp" alt="熱処理デジタルツイン・Unity 工場全体ビュー" width="900" />

# 熱処理デジタルツイン大画面システム

**工場レイアウト・設備 3D モデル・リアルタイム計測データをひとつの大画面へ統合**

[![Platform](https://img.shields.io/badge/対応OS-Windows%2010%20%2F%2011%20x64-0ea5e9)](#クイックスタート)
[![Engine](https://img.shields.io/badge/3D%20エンジン-Unity%202022.3%20URP-111827?logo=unity&logoColor=white)](#システム構成)
[![Stack](https://img.shields.io/badge/構成-Electron%20%7C%20Vue%203%20%7C%20Node.js%20%7C%20.NET%208-2563eb)](#開発とディレクトリ構成)
[![Read-Only PLC](https://img.shields.io/badge/読み取り専用PLC-S7%20%7C%20Modbus%20TCP%20%7C%20OPC%20UA-10b981)](#主な機能)
[![Screenshots](https://img.shields.io/badge/実機スクリーンショット-49%20枚-6366f1)](#画面ハイライト)

[主な機能](#主な機能) · [画面ハイライト](#画面ハイライト) · [システム構成](#システム構成) · [クイックスタート](#クイックスタート) · [導入形態](#導入形態)

</div>

---

## 概要

熱処理工場向けの Windows デジタルツイン＆画面オーサリングシステムです。工場全体・建屋・生産ライン・個別設備へと段階的にドリルダウンし、炉扉・搬送台車・分解ビューと温度トレンド・オフライン状態・警報を同一画面で確認できます。エンジニアは管理画面からレイアウト編集・GLB モデル導入・タグ紐付け・公開を行い、現場担当者は大画面をそのまま監視できます。

> [!IMPORTANT]
> **運用境界**：本システムは状態可視化・データ監視・画面構成専用です。**PLC への書き込みは一切行わず、PLC 制御や安全インターロックを代替しません。** 新規インストールに現場データや認証情報は含まれません。

## 主な機能

| モジュール | 内容 |
| --- | --- |
| **3D 工場・設備巡回** | 全工場 → 建屋 → ライン → 設備へ遷移し、ソリッド・外装透過・分解・主要部品フォーカスを切替。 |
| **工場レイアウト＆資産再利用** | 2D/3D キャンバスで配置・搬入口を整備し、GLB モデル・動作パック・分解構成を同型機間で再利用。 |
| **タグ連動モーション** | 炉扉・台車・ファン等を点位と連動。リミットスイッチ矛盾や通信途絶時は物理位置を推測しません。 |
| **リアルタイム監視＆警報** | Siemens S7 / Modbus TCP / OPC UA 読み取り専用収集、外部 API/DB 連携、トレンド、音声通知に対応。 |
| **画面デザイナー＆公開管理** | グラフ・指標・状態ウィジェットを編集。下書きと本番公開版を分離し、表示中画面を壊しません。 |
| **現場運用＆バックアップ** | 表示と収集の分離配備、独立 WinForms 収集センター、サイト全体バックアップ・オフラインライセンスに対応。 |

## 画面ハイライト

全 49 枚の実機スクリーンショット一覧は[中国語版ギャラリー](./README.zh-CN.md#界面图集)を参照してください。

<table>
  <tr>
    <td align="center" width="50%">
      <img src="./docs/assets/readme/group-map.webp" alt="拠点マップ" width="100%" /><br />
      <sub>拠点マップ＆現場操作センター</sub>
    </td>
    <td align="center" width="50%">
      <img src="./docs/assets/readme/device-exploded.webp" alt="設備分解ビュー" width="100%" /><br />
      <sub>Unity 3D：設備分解＆外装透過</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="./docs/assets/readme/dashboard-designer.png" alt="大画面デザイナー" width="100%" /><br />
      <sub>画面デザイナー（下書き・公開分離）</sub>
    </td>
    <td align="center" width="50%">
      <img src="./docs/assets/readme/collector-status.webp" alt="独立収集センター" width="100%" /><br />
      <sub>独立 WinForms 収集運用センター</sub>
    </td>
  </tr>
</table>

## システム構成

```mermaid
flowchart TB
    PLC["現場 PLC · S7 / Modbus TCP / OPC UA"] -->|読み取り専用ポーリング| Worker["収集プラグイン · 独立プロセス"]
    Worker -->|プライベート IPC| API["Node.js 管理 API ＆ リアルタイム基盤"]
    External["外部 API · DB · ファイル"] -->|読み取り専用取得| API
    API <-->|設定・公開履歴| DB[("データベース")]
    API -->|設定＆リアルタイム値| Runtime["Unity 3D シーン + WebView2 オーバーレイ"]
    API <-->|権限付き編集・公開| Admin["Vue 3 管理画面"]
```

## クイックスタート

### 1. Windows インストーラーで試す

[GitHub Releases](https://github.com/Z7Y-CCCCC/heat-treatment-digital-twin/releases) から検証済み版を取得します（Windows 10 1809+ / Windows 11 x64）。初回起動時は[オフライン有効化](./docs/离线激活与厂商签发.md)とローカル管理者作成を行います。

### 2. ソースから管理画面を起動（隔離 SQLite）

Git と Node.js 22 LTS（22.12.0 以上）を用意し、PowerShell で実行：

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

`http://127.0.0.1:3101/admin` を開いてローカル確認を行えます（Unity 含むフル構成は [`docs/开发交接与仓库约定.md`](./docs/开发交接与仓库约定.md) を参照）。

## 導入形態

| 形態 | ユースケース | データソース |
| --- | --- | --- |
| **表示のみ** | 展示画面・既存上位 API 連携 | 読み取り専用 API/DB またはデモ模擬 |
| **表示＋ローカル収集** | 1 台の Windows PC で収集と 3D 表示を兼務 | Windows サービス収集プラグインを同時導入 |
| **独立収集** | 産業用 PC で収集し表示端末と分離 | 収集プラグインのみ導入（Unity/Electron 不要） |

## 開発とディレクトリ構成

`unity-client/`（Unity 2022.3 URP）・`native-admin-host/`（.NET 8 / WebView2）・`frontend/`（Vue 3）・`backend/`（Node.js / Express）・`desktop/`（Electron）・`collector-service/`・`collector-center/`・`shared/`・`docs/`。パッケージング前は必ず [`AGENTS.md`](./AGENTS.md) と [`打包必看.md`](./打包必看.md) を確認してください。
