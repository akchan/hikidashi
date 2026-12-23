# 使っているライブラリ

`npm run sbom`で作った一覧なので、直接は書き換えない。用途は`scripts/sbom.ts`に書く。間接的な依存も含むすべての一覧は、CycloneDX形式の`sbom.cdx.json`にある。

## 成果物に入るもの

| ライブラリ | 版 | ライセンス | 用途 | 使う場所 |
|---|---|---|---|---|
| @codemirror/commands | 6.11.2 | MIT | Markdown のエディタ：キー操作、取り消し | server |
| @codemirror/lang-markdown | 6.5.3 | MIT | Markdown のエディタ：Markdown の構文解析 | server |
| @codemirror/language | 6.13.1 | MIT | Markdown のエディタ：構文木、コードの色分け | server |
| @codemirror/language-data | 6.5.2 | MIT | コードの色分け：言語の一覧と、言語ごとの読み込み | server |
| @codemirror/state | 6.7.6 | MIT | Markdown のエディタ：本文と変更の管理 | server |
| @codemirror/view | 6.44.4 | MIT | Markdown のエディタ：表示 | server |
| @hono/node-server | 2.1.13 | MIT | 手元で動かすサーバー（serve）：HTTP | server |
| @hono/zod-validator | 0.9.2 | MIT | API の入力の検証 | server |
| @lezer/common | 1.5.7 | MIT | 構文木の型 | server |
| @lezer/highlight | 1.2.5 | MIT | コードの色分け：構文と色の対応 | server |
| @lezer/markdown | 1.8.3 | MIT | Markdown の構文解析：表や数式の拡張 | server |
| @modelcontextprotocol/server | 2.6.0 | Apache-2.0 | MCP サーバー | cli、core、server |
| @tanstack/react-query | 5.108.9 | MIT | サーバーから取得したデータの管理 | server |
| daisyui | 5.8.3 | MIT | 画面の部品の CSS | server |
| diff | 9.0.0 | BSD-3-Clause | 版どうしの差分（行の単位） | core、server |
| hono | 5.0.5 | MIT | Worker のルーティング | server |
| jose | 6.3.1 | MIT | Access の JWT の検証 | server |
| katex | 0.16.47 | MIT | 数式の表示 | server |
| parse5 | 8.1.1 | MIT | HTML の構文解析 | core |
| react | 19.3.1 | MIT | 画面 | server |
| react-dom | 19.3.1 | MIT | 画面 | server |
| rehype-raw | 7.0.0 | MIT | Markdown から HTML への変換 | core |
| rehype-stringify | 10.0.1 | MIT | Markdown から HTML への変換 | core |
| remark-gfm | 4.0.1 | MIT | Markdown の表、脚注など | core |
| remark-math | 6.0.0 | MIT | Markdown の数式 | core |
| remark-parse | 11.0.0 | MIT | Markdown の構文解析 | core |
| remark-rehype | 11.1.2 | MIT | Markdown から HTML への変換 | core |
| tailwindcss | 4.3.5 | MIT | CSS の生成 | server |
| unified | 11.0.5 | MIT | Markdown の変換の土台 | core |
| ws | 8.23.1、8.23.4 | MIT | 手元で動かすサーバー（serve）：更新を知らせる WebSocket | server |
| zod | 4.6.6、4.6.7 | MIT | データの形の検証 | core、server |

間接的な依存を含めると172個。ライセンスの内訳は次のとおり。

| ライセンス | ライブラリ |
|---|---|
| MIT | 166個 |
| Apache-2.0 | @modelcontextprotocol/core、@modelcontextprotocol/server、@opentelemetry/api |
| BSD-2-Clause | entities |
| BSD-3-Clause | diff |
| ISC | @ungap/structured-clone |

## 開発だけに使うもの

| ライブラリ | 版 | ライセンス | 用途 | 使う場所 |
|---|---|---|---|---|
| @cloudflare/vite-plugin | 2.2.3 | MIT | 開発サーバーとビルドで Worker を動かす | server |
| @cloudflare/vitest-plugin | 1.13.2 | MIT | Worker と同じ環境でのテスト | server |
| @modelcontextprotocol/client | 2.6.0 | Apache-2.0 | MCP のテスト | 全体 |
| @tailwindcss/vite | 4.3.5 | MIT | CSS の生成 | server |
| @types/node | 24.19.5 | MIT | 型 | 全体 |
| @types/react | 19.3.4 | MIT | 型 | server |
| @types/react-dom | 19.3.0 | MIT | 型 | server |
| @types/ws | 8.5.10 | MIT | 型 | server |
| @vitejs/plugin-react | 6.4.0 | MIT | React のビルド | server |
| cf | 1.3.0 | MIT OR Apache-2.0 | Cloudflare の CLI | server |
| playwright-core | 1.66.1 | Apache-2.0 | ブラウザでの通しテスト | 全体 |
| typescript | 7.1.2 | Apache-2.0 | 型検査 | 全体 |
| vite（実体は@voidzero-dev/vite-plus-core） | 8.4.2000 | MIT | ビルド | server |
| vite-plus | 1.10.0 | MIT | ビルド、整形、静的検査 | server |
| vitest | 5.1.2 | MIT | テスト | server |

間接的な依存を含めると299個（ほかのOS用のものも数える）。

次のライセンスには、改変や配布のときに守る条件があるので、開発用に限って認めている。

| ライブラリ | ライセンス | 認める理由 |
|---|---|---|
| lightningcssなど12個 | MPL-2.0 | ビルド時に CSS を変換する道具。変更せずに使い、成果物には入らない |
| @img/sharp-libvips-darwin-arm64など14個 | LGPL-3.0-or-later | 手元の開発サーバーが使う画像処理のライブラリ。成果物には入らない |
